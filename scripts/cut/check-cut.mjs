/**
 * The one entry point for certifying a folder made for the public cut: `pnpm check:cut <dir>`.
 *
 *   1. snapshot scan of every file under <dir>                         (leak-scan.mjs)
 *   2. history scan, when <dir> is itself a git repository             (leak-scan.mjs)
 *   3. the packed tarballs, read byte by byte, private needles too     (verify-tarballs.mjs --root --cut)
 *   4. a clean-room install of the tarballs, every entry loaded        (install-check.mjs)
 *
 * It refuses to run without private needles. Every step runs even when an earlier one failed, so one run lists
 * everything the cut must fix. Steps 3 and 4 need built packages: build <dir> first, or pass `--build`, which
 * runs `pnpm install --frozen-lockfile` and `pnpm build` in <dir> AFTER the scans of steps 1 and 2 (so the
 * build's own folders are never scanned as part of the cut). It is deliberately not part of `pnpm check`: run
 * over this private repository it would rightly fail. See README.md in this folder.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { publishablePackages } from '../verify-tarballs.mjs'
import { isGitRepository, scanHistory, scanTree } from './leak-scan.mjs'
import { cutRules, isMain, report } from './lib.mjs'

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function run(label, cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' })
  if (r.status !== 0) console.error(`check-cut: ${label} failed`)
  return r.status === 0
}

export function checkCut(argv) {
  const build = argv.includes('--build')
  const dirs = argv.filter((a) => !a.startsWith('--'))
  if (dirs.length !== 1 || argv.some((a) => a.startsWith('--') && a !== '--build')) {
    console.error('usage: check-cut.mjs [--build] <folder made for the cut>')
    return 2
  }
  const dir = resolve(dirs[0])
  if (!existsSync(dir) || !existsSync(join(dir, 'packages'))) {
    console.error('check-cut: the folder does not exist or has no packages/ folder')
    return 2
  }
  let ctx
  try {
    ctx = cutRules()
  } catch (err) {
    console.error(`check-cut: ${err.message}`)
    return 2
  }

  let ok = true
  try {
    const tree = scanTree(dir, ctx.rules)
    console.log(`check-cut: snapshot: ${tree.files} file(s), ${ctx.needles} private needle(s)`)
    if (report('check-cut snapshot', tree.hits) > 0 || tree.files === 0) ok = false
    if (isGitRepository(dir)) {
      const h = scanHistory(dir, ctx.rules)
      console.log(
        `check-cut: history: ${h.blobs} blob(s), ${h.commits} commit(s), ${h.tags} tag(s)`,
      )
      if (report('check-cut history', h.hits) > 0) ok = false
    } else {
      console.log('check-cut: history: skipped, the folder is not a git repository')
    }
  } catch (err) {
    console.error(`check-cut: a scan could not run: ${String(err.message).split('\n')[0]}`)
    ok = false
  }

  if (build) {
    const built =
      run('pnpm install', 'pnpm', ['install', '--frozen-lockfile'], dir) &&
      run('pnpm build', 'pnpm', ['build'], dir)
    if (!built) return 1
  }
  const missing = publishablePackages(dir).filter(({ dir: d }) => !existsSync(join(d, 'dist')))
  if (missing.length > 0) {
    console.error(
      `check-cut: ${missing.length} publishable package(s) have no dist/: build the folder first, or pass --build`,
    )
    return 1
  }
  ok =
    run(
      'the tarball scan',
      'node',
      [join(SCRIPTS, 'verify-tarballs.mjs'), '--require-extra', '--cut', '--root', dir],
      SCRIPTS,
    ) && ok
  ok =
    run(
      'the clean-room install',
      'node',
      [join(SCRIPTS, 'cut', 'install-check.mjs'), dir],
      SCRIPTS,
    ) && ok

  console.log(ok ? 'check-cut: the cut is clean' : 'check-cut: FAILED')
  return ok ? 0 : 1
}

if (isMain(import.meta.url)) process.exit(checkCut(process.argv.slice(2)))
