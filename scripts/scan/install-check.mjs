/**
 * Clean-room install check: pack every publishable package under `<dir>/packages`, install the tarballs in a
 * fresh temporary folder outside the repository, import and require every entry from there, and run each
 * executable with `--help`.
 *
 *   node scripts/scan/install-check.mjs <dir>
 *
 * It is what a consumer's `npm install` does, so it catches what the workspace links of `scripts/smoke.mjs`
 * hide: a file missing from the tarball, an exports map pointing at nothing, a dependency that does not
 * resolve, a `workspace:` range left in a packed manifest. The packages must already be built. It needs the npm registry for third-party dependencies.
 * Exit 0 on success, 1 on any failure. See README.md in this folder.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { publishablePackages } from '../verify-tarballs.mjs'
import { isMain } from './lib.mjs'

/** The entries of an `exports` map worth loading: `[{ spec, import, require }]` (wildcards are skipped). */
export function entriesOf(name, pkg) {
  const exp = pkg.exports
  if (exp === undefined) return [{ spec: name, import: true, require: true }]
  const map =
    typeof exp === 'string' || exp.import || exp.require || exp.default ? { '.': exp } : exp
  return Object.entries(map)
    .filter(([key]) => key.startsWith('.') && !key.includes('*') && key !== './package.json')
    .map(([key, target]) => {
      const cond = typeof target === 'object' && target !== null ? target : { default: target }
      return {
        spec: key === '.' ? name : `${name}/${key.slice(2)}`,
        import: 'import' in cond || 'default' in cond,
        require: 'require' in cond,
      }
    })
}

/** Run the check; returns a list of failure messages (empty on success). */
export function installCheck(root) {
  const failures = []
  const packages = publishablePackages(root)
  if (packages.length === 0) return ['no publishable package found: nothing to install']
  const work = mkdtempSync(join(tmpdir(), 'install-check-'))
  try {
    if (realpathSync(work).startsWith(realpathSync(root) + sep))
      return ['the temporary folder is inside the folder under test']
    const packs = join(work, 'packs')
    const app = join(work, 'app')
    mkdirSync(packs)
    mkdirSync(app)
    for (const { dir } of packages) {
      try {
        execFileSync('pnpm', ['pack', '--pack-destination', packs], { cwd: dir, stdio: 'pipe' })
      } catch {
        failures.push(`pnpm pack failed in ${dir.slice(resolve(root).length + 1)}`)
      }
    }
    if (failures.length) return failures
    const tarballs = readdirSync(packs).filter((f) => f.endsWith('.tgz'))
    if (tarballs.length !== packages.length)
      return ['the number of tarballs differs from the number of packages']

    // Tarball names are `<name>-<version>.tgz` with `/` and `@` dropped, so map by reading each package's name.
    const deps = {}
    for (const { pkg } of packages) {
      const stem = pkg.name.replace(/^@/, '').replace('/', '-')
      const file = tarballs.find((t) => t === `${stem}-${pkg.version}.tgz`)
      if (file === undefined) return [`no tarball named for ${pkg.name} ${pkg.version}`]
      deps[pkg.name] = `file:${join(packs, file)}`
    }
    writeFileSync(
      join(app, 'package.json'),
      JSON.stringify({
        name: 'clean-room',
        private: true,
        type: 'module',
        dependencies: deps,
        overrides: deps,
      }),
    )
    const npm = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: app,
      encoding: 'utf8',
    })
    if (npm.status !== 0) {
      const tail = `${npm.stdout}\n${npm.stderr}`.trim().split('\n').slice(-8).join('\n')
      return [`npm install of the tarballs failed:\n${tail}`]
    }

    const entries = packages.flatMap(({ pkg }) => entriesOf(pkg.name, pkg))
    for (const { pkg } of packages) {
      const installed = join(app, 'node_modules', pkg.name)
      for (const bin of Object.values(
        typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {}),
      )) {
        if (!existsSync(join(installed, bin))) {
          failures.push(`${pkg.name}: the executable ${bin} is not in the installed package`)
          continue
        }
        const help = spawnSync('node', [join(installed, bin), '--help'], {
          cwd: app,
          encoding: 'utf8',
        })
        if (help.status !== 0 || help.stdout.trim() === '')
          failures.push(
            `${pkg.name}: the executable ${bin} did not print its help (exit ${help.status})`,
          )
      }
      // `pnpm pack` rewrites a `workspace:` or `catalog:` range to a version; one left in a packed manifest
      // cannot be installed by anyone outside this repository.
      const packed = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'])
        for (const [dep, range] of Object.entries(packed[field] ?? {}))
          if (/^(?:workspace|catalog):/.test(range))
            failures.push(`${pkg.name}: ${field} ${dep} still has the range ${range}`)
    }
    const script = `
      import { createRequire } from 'node:module'
      const require = createRequire(import.meta.url)
      const bad = []
      for (const e of ${JSON.stringify(entries)}) {
        if (e.import) try { const m = await import(e.spec); if (typeof m !== 'object') bad.push('import ' + e.spec + ' gave no module') } catch (err) { bad.push('import ' + e.spec + ': ' + String(err.message).split('\\n')[0]) }
        if (e.require) try { const m = require(e.spec); if (typeof m !== 'object') bad.push('require ' + e.spec + ' gave no module') } catch (err) { bad.push('require ' + e.spec + ': ' + String(err.message).split('\\n')[0]) }
      }
      console.log(JSON.stringify(bad))
    `
    writeFileSync(join(app, 'check.mjs'), script)
    const run = spawnSync('node', ['check.mjs'], { cwd: app, encoding: 'utf8' })
    if (run.status !== 0)
      return [...failures, `the entry check crashed: ${run.stderr.split('\n')[0]}`]
    failures.push(...JSON.parse(run.stdout.trim().split('\n').pop()))
    if (failures.length === 0)
      console.log(
        `install-check: ${packages.length} package(s), ${entries.length} entry(ies) loaded from a fresh install`,
      )
    return failures
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  const target = process.argv[2]
  if (!target || !existsSync(join(resolve(target), 'packages'))) {
    console.error('usage: install-check.mjs <folder with a packages/ folder>')
    process.exit(2)
  }
  const failures = installCheck(resolve(target))
  for (const f of failures) console.error(`install-check: ${f}`)
  process.exit(failures.length === 0 ? 0 : 1)
}
