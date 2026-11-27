/**
 * Make the public tree: `node scripts/cut/make-public-tree.mjs --out <dir> [--ref <git ref>] [--repo <dir>]`.
 *
 *   1. export the tracked tree at the ref into an empty <dir>          (git archive)
 *   2. remove every path in scripts/cut/private-paths.txt              (fails when a line matches nothing)
 *   3. copy every file under scripts/cut/public/ over the same path    (the public versions of files that differ)
 *   4. drop the commands that name a removed path from package.json's scripts
 *   5. remove the manifest and scripts/cut/public/ from <dir>
 *
 * Everything is read from the exported tree, never from the working folder, so a ref is cut exactly as it is.
 * It only writes <dir>. See README.md in this folder.
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isMain } from './lib.mjs'
import { cleanEnv, compareWithTree, listTree, TreeError } from './tree-check.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
export const MANIFEST = 'scripts/cut/private-paths.txt'
export const OVERLAY = 'scripts/cut/public'
/** The overlay's own README is the folder's documentation, so it is not copied; this name stands in for the root README. */
const OVERLAY_ROOT_README = 'README.public.md'

export class CutError extends Error {}

/** The paths in the manifest, as `{ path, folder }` with no trailing slash. A bad line fails with its number. */
export function parseManifest(text) {
  const entries = []
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const folder = line.endsWith('/')
    const path = line.replace(/\/+$/, '')
    if (
      path === '' ||
      path.startsWith('/') ||
      path.split('/').some((p) => p === '..' || p === '.')
    ) {
      throw new CutError(`${MANIFEST}:${i + 1}: not a path inside the repository`)
    }
    if (/[*?[\]{}]/.test(path))
      throw new CutError(`${MANIFEST}:${i + 1}: globs are not supported, name the path`)
    entries.push({ path, folder })
  })
  return entries
}

/**
 * Where each overlay file goes: `names` are paths relative to the overlay folder; the result is `{ from, to }`
 * for each file that is copied, `to` being its path in the public tree. The folder's own README is not copied,
 * and `README.public.md` becomes the root `README.md`. The one place this is decided: the tool and the
 * pointer test both ask it.
 */
export function overlayPlan(names) {
  return names
    .filter((f) => f !== 'README.md')
    .map((f) => ({ from: f, to: f === OVERLAY_ROOT_README ? 'README.md' : f }))
}

/** Every file (never a folder) under `dir`, as a path relative to it. */
function filesUnder(dir, base = dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...filesUnder(full, base))
    else if (e.isFile()) out.push(full.slice(base.length + 1))
    else
      throw new CutError(
        `${OVERLAY}/${full.slice(base.length + 1)} is not a regular file; links are not supported`,
      )
  }
  return out.sort()
}

/**
 * Drop from every script in package.json the `&&`-joined commands with an argument that is a removed path or inside one. A script left with
 * no command is an error (nothing here guesses what should replace it). The edit is made on the file's own
 * text: only the changed script values differ, so the formatting stays as it was.
 */
export function rewriteScripts(text, removed) {
  const scripts = JSON.parse(text).scripts ?? {}
  const namesRemoved = (command) =>
    command.split(/\s+/).some((token) => {
      const t = token.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '')
      return removed.some((p) => t === p || t.startsWith(`${p}/`))
    })
  const notes = []
  let out = text
  for (const [name, value] of Object.entries(scripts)) {
    const parts = value.split(' && ')
    const kept = parts.filter((c) => !namesRemoved(c))
    if (kept.length === parts.length) continue
    for (const c of parts.filter((c) => namesRemoved(c)))
      notes.push(`dropped \`${c}\` from ${name}`)
    if (kept.length === 0) {
      throw new CutError(
        `package.json: script "${name}" would be left empty; supply a public package.json in the overlay instead`,
      )
    }
    const old = JSON.stringify(value)
    if (out.split(old).length !== 2)
      throw new CutError(`package.json: cannot edit script "${name}" safely`)
    out = out.replace(old, () => JSON.stringify(kept.join(' && ')))
  }
  return { text: out, notes }
}

function run(label, cmd, args, cwd, env) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (r.status !== 0) {
    throw new CutError(`${label} failed: ${(r.stderr || r.error?.message || '').trim()}`)
  }
  return r.stdout
}

/**
 * Make the public tree of `ref` in `out`. Returns what it did, by path: `{ removed, replaced, added, notes }`.
 * Throws a CutError when the output is not empty, a manifest line matches nothing, or an overlay file would
 * land in a removed path; then `out` is left as it was at the failure (it is a scratch folder).
 */
export function makePublicTree({ out, ref = 'HEAD', repo = REPO_ROOT }) {
  const target = resolve(out)
  if (existsSync(target)) {
    if (!lstatSync(target).isDirectory()) throw new CutError(`${out} exists and is not a folder`)
    if (readdirSync(target).length > 0)
      throw new CutError(`${out} is not empty: refusing to write into it`)
  } else mkdirSync(target, { recursive: true })

  // git and tar run in a fresh environment: the caller's git config (an attributes file with export-ignore,
  // core.autocrlf, ...) must not change the tree. The extracted folder is then compared with the ref's own
  // tree, so anything that still changed it (a rule in the repository's .gitattributes) fails here.
  const scratch = mkdtempSync(join(tmpdir(), 'make-public-tree-'))
  try {
    const env = cleanEnv(join(scratch, 'home'))
    mkdirSync(env.HOME)
    const tar = join(scratch, 'tree.tar')
    run('git archive', 'git', ['-C', repo, 'archive', '--format=tar', '-o', tar, ref], repo, env)
    run('tar', 'tar', ['-xf', tar, '-C', target], repo, env)
    const lsTree = run('git ls-tree', 'git', ['-C', repo, 'ls-tree', '-r', '-z', ref], repo, env)
    let problems
    try {
      problems = compareWithTree(target, listTree(target), lsTree)
    } catch (err) {
      if (err instanceof TreeError) throw new CutError(err.message)
      throw err
    }
    if (problems.length > 0) {
      throw new CutError(
        `the exported folder differs from the tree of ${ref} in ${problems.length} path(s) ` +
          `(an export-ignore or export-subst rule in .gitattributes is the usual cause):\n  ${problems.slice(0, 10).join('\n  ')}`,
      )
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  const manifestPath = join(target, MANIFEST)
  if (!existsSync(manifestPath)) throw new CutError(`${ref} has no ${MANIFEST}`)
  const entries = parseManifest(readFileSync(manifestPath, 'utf8'))

  const removed = []
  const missing = []
  for (const { path, folder } of entries) {
    const found = lstatSyncSafe(join(target, path))
    if (found && (!folder || found.isDirectory())) removed.push(path)
    else missing.push(path)
  }
  if (missing.length > 0) {
    throw new CutError(
      `${MANIFEST} names ${missing.length} path(s) that do not exist at ${ref}: ${missing.join(', ')}`,
    )
  }

  // The overlay is read before anything is removed, and checked against the removed paths first.
  const overlayDir = join(target, OVERLAY)
  const overlay = existsSync(overlayDir) ? overlayPlan(filesUnder(overlayDir)) : []
  const inRemoved = (p) => removed.find((r) => p === r || p.startsWith(`${r}/`))
  const clash = overlay.filter((o) => inRemoved(o.to))
  if (clash.length > 0) {
    throw new CutError(
      `${OVERLAY} holds ${clash.length} file(s) that would land in a removed path: ${clash.map((o) => o.to).join(', ')}`,
    )
  }

  for (const path of removed) {
    rmSync(join(target, path), { recursive: true, force: true })
    pruneEmptyParents(target, path)
  }

  const replaced = []
  const added = []
  for (const { from, to } of overlay) {
    const dest = join(target, to)
    const existing = lstatSyncSafe(dest)
    if (existing?.isDirectory())
      throw new CutError(`${OVERLAY}/${from} would replace the folder ${to}`)
    if (existing) {
      unlinkSync(dest)
      replaced.push(to)
    } else added.push(to)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(overlayDir, from), dest)
  }

  const notes = []
  const pkgPath = join(target, 'package.json')
  if (existsSync(pkgPath)) {
    const { text, notes: n } = rewriteScripts(readFileSync(pkgPath, 'utf8'), removed)
    if (n.length > 0) writeFileSync(pkgPath, text)
    notes.push(...n)
  }

  rmSync(manifestPath)
  pruneEmptyParents(target, MANIFEST)
  rmSync(overlayDir, { recursive: true, force: true })
  pruneEmptyParents(target, OVERLAY)
  return { removed, replaced, added, notes }
}

/** Remove the folders a removal left empty, going up from `path` and stopping at the first one that is not. */
function pruneEmptyParents(root, path) {
  for (
    let dir = dirname(join(root, path));
    dir !== root && dir.startsWith(root);
    dir = dirname(dir)
  ) {
    if (!existsSync(dir) || readdirSync(dir).length > 0) return
    rmSync(dir, { recursive: true })
  }
}

function lstatSyncSafe(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function main(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: { out: { type: 'string' }, ref: { type: 'string' }, repo: { type: 'string' } },
      allowPositionals: false,
    }))
  } catch (err) {
    console.error(`make-public-tree: ${err.message}`)
    values = null
  }
  if (!values?.out) {
    console.error(
      'usage: make-public-tree.mjs --out <empty folder> [--ref <git ref, default HEAD>] [--repo <folder>]',
    )
    return 2
  }
  try {
    const r = makePublicTree({
      out: values.out,
      ref: values.ref ?? 'HEAD',
      repo: values.repo ? resolve(values.repo) : REPO_ROOT,
    })
    for (const p of r.removed) console.log(`make-public-tree: removed ${p}`)
    for (const p of r.replaced) console.log(`make-public-tree: replaced ${p}`)
    for (const p of r.added) console.log(`make-public-tree: added ${p}`)
    for (const n of r.notes) console.log(`make-public-tree: package.json: ${n}`)
    console.log(
      `make-public-tree: ${r.removed.length} removed, ${r.replaced.length} replaced, ${r.added.length} added, in ${resolve(values.out)}`,
    )
    return 0
  } catch (err) {
    if (!(err instanceof CutError)) throw err
    console.error(`make-public-tree: ${err.message}`)
    return 1
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
