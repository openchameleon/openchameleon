#!/usr/bin/env node
// Each workspace package's tarball holds only its own files.
//
// For every packages/<pkg>, `npm pack --dry-run --json --ignore-scripts` lists what would ship (it writes
// no file, runs no lifecycle script and does not contact the registry). Every listed file must be
// package.json, README.md, LICENSE or NOTICE at the package root, or sit under dist/; none may be a src folder,
// test, build-info, env or configuration file at any depth. A package that lists no `dist` file fails too (run the build first).
//
// With tarball paths as arguments (`node scripts/checks/tarballs.mjs a.tgz b.tgz`) it holds those packed
// files to the same rules instead, listing each with `tar -tzf`, for checking a tarball made elsewhere.
//
// Output: one line per stray file, then a summary; FAILED and exit 1 on any problem, OK and exit 0 otherwise.
// Built-in probes are replayed first, so weakening a rule fails the check itself.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Files allowed at a package's root, besides everything under dist/. A package that needs more adds one line.
const ROOT_FILES = ['package.json', 'README.md', 'LICENSE', 'NOTICE']

// Never shipped, at any depth (dist/ included).
const DENIED = [
  [/(^|\/)src\//, 'a src folder'],
  [/(^|\/)(tests?|__tests__)\//, 'a test folder'],
  [/\.(test|spec|bench)\.([cm]?[jt]sx?|d\.[cm]?ts)(\.map)?$/, 'a test file'],
  [/\.tsbuildinfo$/, 'a build-info file'],
  [/(^|\/)\.env[^/]*$/, 'an env file'],
  [
    /(^|\/)(tsconfig[^/]*\.json|tsup\.config\.[^/]+|vitest[^/]*\.config\.[^/]+|eslint[^/]*|\.eslintrc[^/]*|\.prettierrc[^/]*|prettier\.config\.[^/]+|\.npmrc)$/,
    'a configuration file',
  ],
]

/** The stray files among the packed paths: a list of "path: reason". */
export function strays(packed) {
  const found = []
  for (const file of packed) {
    const reasons = []
    if (!ROOT_FILES.includes(file) && !file.startsWith('dist/'))
      reasons.push('not package.json, README.md, LICENSE, NOTICE or under dist/')
    for (const [pattern, reason] of DENIED) if (pattern.test(file)) reasons.push(reason)
    if (reasons.length) found.push(`${file}: ${reasons.join(', ')}`)
  }
  return found
}

const CLEAN = [
  'package.json',
  'README.md',
  'LICENSE',
  'NOTICE',
  'dist/index.js',
  'dist/index.cjs',
  'dist/index.js.map',
  'dist/index.d.ts',
  'dist/index.d.cts',
  'dist/a/b.d.ts',
]
const PROBES = [
  ['a clean tarball passes', CLEAN, 0],
  ['a file outside the allow-list fails', [...CLEAN, 'CHANGELOG.md'], 1],
  ['a docs file fails', [...CLEAN, 'docs/x.md'], 1],
  ['src at the root fails', [...CLEAN, 'src/index.ts'], 1],
  ['a src folder inside dist fails', [...CLEAN, 'dist/src/index.ts'], 1],
  [
    'a test declaration inside dist fails',
    [...CLEAN, 'dist/x.test.d.ts', 'dist/x.spec.d.ts', 'dist/y.test.d.cts', 'dist/z.test.js'],
    4,
  ],
  ['a tests folder fails', [...CLEAN, 'dist/__tests__/a.js', 'tests/a.ts'], 2],
  ['a build-info file fails', [...CLEAN, 'dist/tsconfig.tsbuildinfo'], 1],
  ['an env file fails', [...CLEAN, 'dist/.env.local'], 1],
  [
    'configs fail, inside dist too',
    [...CLEAN, 'tsconfig.json', 'dist/tsup.config.ts', 'vitest.config.ts', 'eslint.config.js'],
    4,
  ],
  ['a source map in dist passes, outside it fails', [...CLEAN, 'index.js.map'], 1],
  ['a file whose name only starts like dist fails', [...CLEAN, 'distribution/a.js'], 1],
]

/** Is this module the script node was started with? Follows symlinks and reads %20-style paths as paths. */
export function isMain(metaUrl, argv1) {
  if (!argv1) return false
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href
  } catch {
    return false
  }
}

/** Probe: a symlink to this script under a folder with a space is main; an unrelated file is not. */
function isMainProbeOk() {
  const dir = mkdtempSync(join(tmpdir(), 'oc main probe '))
  try {
    const link = join(dir, 'linked script.mjs')
    const other = join(dir, 'other.mjs')
    symlinkSync(fileURLToPath(import.meta.url), link)
    writeFileSync(other, '')
    return isMain(import.meta.url, link) && !isMain(import.meta.url, other)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runProbes() {
  const bad = PROBES.filter(([, packed, count]) => strays(packed).length !== count)
  for (const [name] of bad) console.log(`probe misread: ${name}`)
  const mainOk = isMainProbeOk()
  if (!mainOk)
    console.log(
      'probe misread: the script is not recognised as main through a symlink in a spaced path',
    )
  return bad.length === 0 && mainOk
}

/** Check packed tarballs: the listing of each, read with tar, minus npm's leading `package/` folder. */
function checkTarballs(files) {
  let problems = 0
  let total = 0
  for (const file of files) {
    let packed
    try {
      const out = execFileSync('tar', ['-tzf', file], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      packed = out
        .split('\n')
        .filter((l) => l && !l.endsWith('/'))
        .map((l) => l.replace(/^package\//, ''))
    } catch {
      console.log(`${file}: could not list the tarball`)
      problems += 1
      continue
    }
    total += packed.length
    if (!packed.some((f) => f.startsWith('dist/'))) {
      console.log(`${file}: no dist file in the tarball`)
      problems += 1
    }
    for (const line of strays(packed)) {
      console.log(`${file}: stray file ${line}`)
      problems += 1
    }
  }
  if (problems) {
    console.log(`tarballs: ${problems} problem(s) across ${files.length} tarballs. FAILED`)
    return 1
  }
  console.log(`tarballs: ${total} files in ${files.length} tarballs, all allowed. OK`)
  return 0
}

function main() {
  if (!runProbes()) {
    console.log('tarballs: FAILED (the rule no longer reads its own examples)')
    return 1
  }
  if (process.argv.length > 2) return checkTarballs(process.argv.slice(2))
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const packagesDir = join(root, 'packages')
  const names = readdirSync(packagesDir).filter((n) =>
    existsSync(join(packagesDir, n, 'package.json')),
  )
  if (names.length === 0) {
    console.log('tarballs: FAILED (scope error: no packages found)')
    return 1
  }
  let problems = 0
  let total = 0
  for (const name of names) {
    const dir = join(packagesDir, name)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    let packed
    try {
      const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      packed = JSON.parse(out)[0].files.map((f) => f.path)
    } catch {
      console.log(`${manifest.name}: npm pack --dry-run failed`)
      problems += 1
      continue
    }
    total += packed.length
    if (!packed.some((f) => f.startsWith('dist/'))) {
      console.log(`${manifest.name}: no dist file in the tarball (run the build first)`)
      problems += 1
    }
    for (const line of strays(packed)) {
      console.log(`${manifest.name}: stray file ${line}`)
      problems += 1
    }
  }
  if (problems) {
    console.log(`tarballs: ${problems} problem(s) across ${names.length} packages. FAILED`)
    return 1
  }
  console.log(`tarballs: ${total} files in ${names.length} tarballs, all allowed. OK`)
  return 0
}

if (isMain(import.meta.url, process.argv[1])) process.exit(main())
