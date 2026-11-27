/**
 * The leak scan for the public cut: every byte of a folder, and every object of a git repository's history.
 *
 *   node scripts/cut/leak-scan.mjs --snapshot <dir>    every file under <dir>, text and binary, read as bytes
 *   node scripts/cut/leak-scan.mjs --history <repo>    every blob reachable from every ref, every commit's
 *                                                      author, committer and message, every tag's message
 *
 * The rules are the public ones plus the private needles (see `lib.mjs`). Exit 0 clean, 1 on any hit, 2 when
 * the scan could not run or would have scanned nothing. Hits name the rule and the place, never the text.
 * See README.md in this folder.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { cutRules, findings, isMain, labelPath, report } from './lib.mjs'

/** Every file and symlink under `root`, as relative paths; the top-level `.git` folder is not part of a snapshot. */
function walk(root) {
  const out = []
  const visit = (abs) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const child = join(abs, entry.name)
      if (abs === root && entry.name === '.git') continue
      if (entry.isDirectory()) visit(child)
      else out.push(relative(root, child))
    }
  }
  visit(root)
  return out.sort()
}

/**
 * Scan every file under `root`. A symlink is not followed; the text of the link itself is scanned.
 * Returns `{ files, hits }`; each hit is `{ rule, where, lines }`.
 */
export function scanTree(root, rules) {
  const hits = []
  const files = walk(root)
  files.forEach((rel, i) => {
    const abs = join(root, rel)
    const { label, inPath } = labelPath(rel, rules, i + 1)
    for (const f of inPath) hits.push({ ...f, rule: `${f.rule} (in the path)`, where: label })
    const data = lstatSync(abs).isSymbolicLink()
      ? Buffer.from(readlinkSync(abs))
      : readFileSync(abs)
    for (const f of findings(data, rules)) hits.push({ ...f, where: label })
  })
  return { files: files.length, hits }
}

const git = (repo, args, input) =>
  execFileSync('git', ['-C', repo, ...args], {
    input,
    maxBuffer: 1 << 30,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

/** Split a raw commit or tag object into its header fields and message. */
function parseObject(raw) {
  const text = raw.toString('utf8')
  const cut = text.indexOf('\n\n')
  const head = cut < 0 ? text : text.slice(0, cut)
  const message = cut < 0 ? '' : text.slice(cut + 2)
  const fields = []
  for (const line of head.split('\n')) {
    if (line.startsWith(' ') && fields.length > 0) fields[fields.length - 1].text += `\n${line}`
    else fields.push({ name: line.split(' ')[0], text: line })
  }
  return { fields: fields.filter((f) => f.name !== 'tree' && f.name !== 'parent'), message }
}

/**
 * Scan every object reachable from every ref of the repository at `repo`. Returns
 * `{ blobs, commits, tags, hits }`.
 */
export function scanHistory(repo, rules) {
  const listing = git(repo, ['rev-list', '--objects', '--all']).toString('utf8').split('\n')
  const paths = new Map() // object id -> the path git first saw it at
  const ids = []
  for (const line of listing) {
    if (line === '') continue
    const sp = line.indexOf(' ')
    const id = sp < 0 ? line : line.slice(0, sp)
    ids.push(id)
    if (sp > 0) paths.set(id, line.slice(sp + 1))
  }
  if (ids.length === 0) throw new Error('the repository has no reachable object: nothing to scan')

  const types = new Map()
  for (const line of git(repo, ['cat-file', '--batch-check'], ids.join('\n') + '\n')
    .toString('utf8')
    .split('\n')) {
    const [id, type] = line.split(' ')
    if (type !== undefined) types.set(id, type)
  }

  const hits = []
  const counts = { blobs: 0, commits: 0, tags: 0 }
  let ordinal = 0
  const scanned = ids.filter((id) => ['blob', 'commit', 'tag'].includes(types.get(id)))
  // A tree names files: every distinct path git listed is scanned once as a name.
  for (const p of new Set(paths.values())) {
    ordinal += 1
    const { label, inPath } = labelPath(p, rules, ordinal)
    for (const f of inPath) hits.push({ ...f, rule: `${f.rule} (in a path)`, where: label })
  }

  for (let at = 0; at < scanned.length; at += 500) {
    const batch = scanned.slice(at, at + 500)
    const buf = git(repo, ['cat-file', '--batch'], batch.join('\n') + '\n')
    let off = 0
    while (off < buf.length) {
      const nl = buf.indexOf(0x0a, off)
      if (nl < 0) break
      const [id, type, size] = buf.toString('utf8', off, nl).split(' ')
      const n = Number(size)
      if (!Number.isFinite(n)) throw new Error('git cat-file gave a header this scan cannot read')
      off = nl + 1
      const body = buf.subarray(off, off + n)
      off += n + 1
      const short = id.slice(0, 10)
      if (type === 'blob') {
        counts.blobs += 1
        const p = paths.get(id)
        const named =
          p === undefined
            ? 'a blob with no path'
            : labelPath(p, rules, 0).inPath.length
              ? 'a path withheld'
              : p
        for (const f of findings(body, rules))
          hits.push({ ...f, where: `${named} (blob ${short})` })
      } else {
        counts[type === 'commit' ? 'commits' : 'tags'] += 1
        const { fields, message } = parseObject(body)
        const what = type === 'commit' ? 'commit' : 'tag'
        for (const field of fields)
          for (const f of findings(field.text, rules))
            hits.push({ ...f, where: `${what} ${short} ${field.name}` })
        for (const f of findings(message, rules))
          hits.push({ ...f, where: `${what} ${short} message` })
      }
    }
  }
  return { ...counts, hits }
}

/** `true` when `dir` is the top level of a git repository (or a bare one). */
export function isGitRepository(dir) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  if (r.status === 0) return realpathSync(r.stdout.trim()) === realpathSync(dir)
  return (
    spawnSync('git', ['-C', dir, 'rev-parse', '--is-bare-repository'], {
      encoding: 'utf8',
    }).stdout.trim() === 'true'
  )
}

function main(argv) {
  const [mode, target] = argv
  if (!['--snapshot', '--history'].includes(mode) || !target || argv.length !== 2) {
    console.error('usage: leak-scan.mjs --snapshot <dir> | --history <git repository>')
    return 2
  }
  const dir = resolve(target)
  if (!existsSync(dir)) {
    console.error(`leak-scan: ${target} does not exist`)
    return 2
  }
  let ctx
  try {
    ctx = cutRules()
  } catch (err) {
    console.error(`leak-scan: ${err.message}`)
    return 2
  }
  try {
    if (mode === '--snapshot') {
      const { files, hits } = scanTree(dir, ctx.rules)
      if (files === 0) throw new Error('the folder holds no file: nothing to scan')
      console.log(`leak-scan: snapshot of ${files} file(s), ${ctx.needles} private needle(s)`)
      if (report('leak-scan', hits) > 0) return 1
      console.log('leak-scan: snapshot clean')
      return 0
    }
    if (!isGitRepository(dir)) throw new Error(`${target} is not a git repository`)
    const { blobs, commits, tags, hits } = scanHistory(dir, ctx.rules)
    console.log(
      `leak-scan: history of ${blobs} blob(s), ${commits} commit(s), ${tags} tag(s), ${ctx.needles} private needle(s)`,
    )
    if (report('leak-scan', hits) > 0) return 1
    console.log('leak-scan: history clean')
    return 0
  } catch (err) {
    console.error(`leak-scan: could not scan: ${err.message.split('\n')[0]}`)
    return 2
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
