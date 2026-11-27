/**
 * What the two cut tools share: a fresh environment for git and tar, a list of the files in a folder, and the
 * comparison of a folder with a git tree (every path, mode and blob), with the blob ids computed here and not by
 * git, so a git filter or attribute that changes a byte cannot hide.
 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'

export class TreeError extends Error {}

/**
 * The environment a child gets: `PATH` and an empty home folder, no system or global git config, and nothing
 * else of the caller's (so no inherited `GIT_*` variable, `TAR_OPTIONS` or locale). `extra` is added last.
 */
export function cleanEnv(home, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    ...extra,
  }
}

/** Every file or link under `dir` (never a folder, never followed), as `{ path, link, exec }`, sorted. */
export function listTree(dir, base = dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    const rel = full.slice(base.length + 1)
    if (e.name === '.git') {
      throw new TreeError(`the tree holds a .git entry (${rel}); a plain folder is needed`)
    }
    if (e.isDirectory()) out.push(...listTree(full, base))
    else {
      const st = lstatSync(full)
      out.push({ path: rel, link: st.isSymbolicLink(), exec: (st.mode & 0o111) !== 0 })
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1))
}

/** The git blob id of a file's bytes (or of a link's text), computed here and so independent of git's filters. */
export function blobId(dir, file) {
  const bytes = file.link
    ? Buffer.from(readlinkSync(join(dir, file.path)))
    : readFileSync(join(dir, file.path))
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/**
 * Compare the files in `dir` (as listed by `listTree`) with the output of `git ls-tree -r -z`. Returns one line
 * per path that is missing, extra or different in mode or content.
 */
export function compareWithTree(dir, files, lsTreeZ) {
  const committed = new Map()
  for (const entry of lsTreeZ.split('\0').filter(Boolean)) {
    const [meta, path] = entry.split('\t')
    const [mode, , id] = meta.split(' ')
    committed.set(path, { mode, id })
  }
  const problems = []
  for (const f of files) {
    const have = committed.get(f.path)
    const mode = f.link ? '120000' : f.exec ? '100755' : '100644'
    if (!have) problems.push(`${f.path}: not in the git tree`)
    else if (have.mode !== mode || have.id !== blobId(dir, f)) problems.push(`${f.path}: differs`)
    committed.delete(f.path)
  }
  for (const path of committed.keys())
    problems.push(`${path}: in the git tree but not in the folder`)
  return problems
}
