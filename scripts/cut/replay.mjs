/**
 * Replay a folder as a curated git history:
 * `node scripts/cut/replay.mjs --tree <dir> --plan <plan.json> --out <empty folder> --author "<name> <email>"`.
 *
 * The plan is an ordered list of `{ "message", "date", "paths": [globs] }`. Each layer becomes one commit with
 * the files its globs match that no earlier layer took; the files no layer matches go in a last commit, and are
 * reported so the plan can be fixed. The final commit's tree must equal <dir> byte for byte, or this fails.
 *
 * Author, committer and dates come only from the arguments and the plan. Git runs with a fresh environment, an
 * empty home folder, no system or global config and no hooks, so nothing from the machine's git setup, its
 * environment or its clock reaches a commit. See README.md in this folder.
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMain } from './lib.mjs'
import { cleanEnv, compareWithTree, listTree, TreeError } from './tree-check.mjs'

export class ReplayError extends Error {}

/** `Name <email>` as `{ name, email }`. */
export function parseAuthor(text) {
  const m = /^([^<>]+?) <([^<>\s@]+@[^<>\s@]+)>$/.exec(text ?? '')
  if (!m) throw new ReplayError('--author must look like "Name <email@address>"')
  return { name: m[1], email: m[2] }
}

/**
 * A glob as a test on a repository-relative path. `**` crosses folders, `*` and `?` stay inside one, `{a,b}`
 * picks one of its parts. A pattern with no glob characters, or ending in `/`, also matches everything inside
 * the folder it names.
 */
export function globMatcher(glob) {
  if (glob === '' || glob.startsWith('/') || glob.split('/').includes('..')) {
    throw new ReplayError(`"${glob}" is not a path inside the tree`)
  }
  const pattern = glob.replace(/^\.\//, '')
  const folder = pattern.endsWith('/')
  let re = ''
  let depth = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i += 1
      }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '{') {
      depth += 1
      re += '(?:'
    } else if (c === '}' && depth > 0) {
      depth -= 1
      re += ')'
    } else if (c === ',' && depth > 0) re += '|'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  if (depth !== 0) throw new ReplayError(`"${glob}" has an unclosed {`)
  const whole = new RegExp(`^${re}$`)
  const inside = new RegExp(`^${folder ? re : `${re}/`}.*$`)
  return (path) => whole.test(path) || inside.test(path)
}

/** A plan date as milliseconds (Date.parse rejects a minute or second past 59), or NaN unless it is a real date and time with a zone, like 2026-11-26T11:51:22-08:00. */
function parseDate(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:Z|[+-]\d\d:\d\d)$/.exec(text ?? '')
  if (!m) return NaN
  const [y, mo, d, h] = m.slice(1).map(Number)
  const day = new Date(Date.UTC(y, mo - 1, d))
  if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23) return NaN
  return Date.parse(text)
}

/** The plan file, checked: an ordered, non-empty list; dates parse and never go backwards. */
export function loadPlan(file) {
  let plan
  try {
    plan = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new ReplayError(`cannot read the plan ${file}: ${err.message}`)
  }
  if (!Array.isArray(plan) || plan.length === 0)
    throw new ReplayError('the plan must be a non-empty list')
  let previous = -Infinity
  plan.forEach((layer, i) => {
    const at = `plan layer ${i + 1}`
    if (typeof layer?.message !== 'string' || layer.message.trim() === '')
      throw new ReplayError(`${at}: no message`)
    const time = parseDate(layer.date)
    if (Number.isNaN(time))
      throw new ReplayError(`${at}: "date" must look like 2026-11-26T11:51:22-08:00`)
    if (time < previous)
      throw new ReplayError(`${at}: its date is earlier than the layer before it`)
    previous = time
    if (
      !Array.isArray(layer.paths) ||
      layer.paths.length === 0 ||
      layer.paths.some((p) => typeof p !== 'string')
    ) {
      throw new ReplayError(`${at}: "paths" must be a non-empty list of globs`)
    }
    layer.paths.forEach(globMatcher)
  })
  return plan
}

/**
 * Replay `tree` into `out` following `plan`, committed as `author`. Returns `{ commits, leftover }`, where each
 * commit is `{ id, date, message, files }` and `leftover` lists the paths no layer matched.
 */
export function replay({ tree, plan, out, author }) {
  const source = resolve(tree)
  const target = resolve(out)
  if (!existsSync(source) || !lstatSync(source).isDirectory())
    throw new ReplayError(`${tree} is not a folder`)
  if (existsSync(target)) {
    if (!lstatSync(target).isDirectory()) throw new ReplayError(`${out} exists and is not a folder`)
    if (readdirSync(target).length > 0)
      throw new ReplayError(`${out} is not empty: refusing to write into it`)
  } else mkdirSync(target, { recursive: true })

  let files
  try {
    files = listTree(source)
  } catch (err) {
    if (err instanceof TreeError) throw new ReplayError(err.message)
    throw err
  }
  if (files.length === 0) throw new ReplayError(`${tree} holds no files`)
  const layers = plan.map((layer) => ({
    ...layer,
    matchers: layer.paths.map(globMatcher),
    files: [],
  }))
  const taken = new Set()
  for (const layer of layers) {
    for (const f of files) {
      if (taken.has(f.path) || !layer.matchers.some((m) => m(f.path))) continue
      layer.files.push(f.path)
      taken.add(f.path)
    }
  }
  const empty = layers.map((l, i) => (l.files.length === 0 ? i + 1 : 0)).filter(Boolean)
  if (empty.length > 0) {
    throw new ReplayError(
      `plan layer(s) ${empty.join(', ')} match no file that an earlier layer did not take`,
    )
  }
  const leftover = files.filter((f) => !taken.has(f.path)).map((f) => f.path)
  const all = [...layers]
  if (leftover.length > 0) {
    all.push({
      message: 'Add the remaining files',
      date: plan[plan.length - 1].date,
      files: leftover,
    })
  }

  cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: false })

  const home = mkdtempSync(join(tmpdir(), 'replay-home-'))
  const gitArgs = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.safecrlf=false',
    '-c',
    'core.fsmonitor=false',
  ]
  const git = (args, env = {}, input) => {
    const r = spawnSync('git', [...gitArgs, ...args], {
      cwd: target,
      input,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      env: cleanEnv(home, env),
    })
    if (r.status !== 0)
      throw new ReplayError(`git ${args[0]} failed: ${(r.stderr || r.error?.message || '').trim()}`)
    return r.stdout
  }

  try {
    git(['init', '-q', '-b', 'main', '--template=', '.'])
    const commits = []
    for (const layer of all) {
      git(
        ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
        {},
        `${layer.files.join('\0')}\0`,
      )
      git(
        ['commit', '-q', '--no-gpg-sign', '-F', '-'],
        {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_AUTHOR_DATE: layer.date,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email,
          GIT_COMMITTER_DATE: layer.date,
        },
        `${layer.message.trim()}\n`,
      )
      commits.push({
        id: git(['rev-parse', 'HEAD']).trim(),
        date: layer.date,
        message: layer.message.trim().split('\n')[0],
        files: layer.files.length,
      })
    }

    const problems = compareWithTree(source, files, git(['ls-tree', '-r', '-z', 'HEAD']))
    if (problems.length > 0) {
      throw new ReplayError(
        `the final commit's tree differs from ${tree} in ${problems.length} path(s):\n  ${problems.slice(0, 10).join('\n  ')}`,
      )
    }
    return { commits, leftover }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function main(argv) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        tree: { type: 'string' },
        plan: { type: 'string' },
        out: { type: 'string' },
        author: { type: 'string' },
      },
      allowPositionals: false,
    }))
  } catch (err) {
    console.error(`replay: ${err.message}`)
    values = null
  }
  if (!values?.tree || !values.plan || !values.out || !values.author) {
    console.error(
      'usage: replay.mjs --tree <folder> --plan <plan.json> --out <empty folder> --author "<name> <email>"',
    )
    return 2
  }
  try {
    const author = parseAuthor(values.author)
    const result = replay({
      tree: values.tree,
      plan: loadPlan(values.plan),
      out: values.out,
      author,
    })
    for (const c of result.commits) {
      console.log(
        `replay: ${c.id.slice(0, 10)} ${c.date} ${String(c.files).padStart(4)} file(s)  ${c.message}`,
      )
    }
    if (result.leftover.length > 0) {
      console.log(
        `replay: ${result.leftover.length} file(s) matched no layer and are in the last commit; add them to the plan:`,
      )
      for (const p of result.leftover.slice(0, 50)) console.log(`  ${p}`)
      if (result.leftover.length > 50) console.log(`  ... ${result.leftover.length - 50} more`)
    }
    console.log(
      `replay: ${result.commits.length} commit(s) in ${resolve(values.out)}; the last tree equals ${values.tree}`,
    )
    return 0
  } catch (err) {
    if (!(err instanceof ReplayError)) throw err
    console.error(`replay: ${err.message}`)
    return 1
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
