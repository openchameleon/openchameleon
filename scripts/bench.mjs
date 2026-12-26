// Measures the built library and keeps the published table equal to what was measured.
//   node --expose-gc scripts/bench.mjs   measure, write bench-results.json, rewrite the tables
//   node scripts/bench.mjs --check       fail when a table differs from bench-results.json
// The check times nothing. See README.md beside this file.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, URL } from 'node:url'

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
const RESULTS = at('scripts/bench-results.json')
const TABLES = ['packages/openchameleon/README.md', 'guide/limits-and-scale.md']
const BEGIN = '<!-- bench:begin (written by scripts/bench.mjs) -->'
const END = '<!-- bench:end -->'

const whole = (n) => Math.round(n).toLocaleString('en-US')

/** The Markdown between the markers, from the results alone. Padded as Prettier pads a table. */
function render(results) {
  const table = (rows) => {
    const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)))
    const line = (row, fill = ' ') =>
      `| ${row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i], fill) : cell.padStart(widths[i], fill))).join(' | ')} |`
    const rule = widths.map((width, i) =>
      i === 0 ? '-'.repeat(width) : `${'-'.repeat(width - 1)}:`,
    )
    return [line(rows[0]), `| ${rule.join(' | ')} |`, ...rows.slice(1).map((row) => line(row))]
  }
  const { node, cpu, date, commit, calls, instances } = results
  return [
    `Measured on ${date} at commit \`${commit}\`, Node ${node}, ${cpu}, one core, in memory.`,
    '',
    ...table([
      ['`getVariation` calls per second', '1 instance', '250 instances'],
      ...calls.map((row) => [row.name, whole(row.one), whole(row.many)]),
    ]),
    '',
    ...table([
      ['With 250 instances', 'Measured'],
      ['Start: `create()` over a local folder', `${instances.startMs} ms`],
      ['One refresh with nothing changed', `${instances.refreshMs} ms`],
      ['Heap held per instance', `${instances.heapKb} KB`],
    ]),
  ].join('\n')
}

/** A document with its table block replaced, or an error when it has no markers. */
function withTable(path, block) {
  const text = readFileSync(at(path), 'utf8')
  const from = text.indexOf(BEGIN)
  const to = text.indexOf(END)
  if (from < 0 || to < from) throw new Error(`${path}: the bench markers are missing`)
  return `${text.slice(0, from + BEGIN.length)}\n\n${block}\n\n${text.slice(to)}`
}

function check() {
  const block = render(JSON.parse(readFileSync(RESULTS, 'utf8')))
  const stale = TABLES.filter((path) => withTable(path, block) !== readFileSync(at(path), 'utf8'))
  for (const path of stale) console.error(`${path}: the table differs from bench-results.json`)
  if (stale.length > 0) process.exit(1)
  console.log(`bench: ${TABLES.length} tables match bench-results.json. OK`)
}

/** Calls per second: the best of five timed rounds after a warm-up. */
function rate(call) {
  const OPS = 300_000
  for (let i = 0; i < OPS; i++) call(i)
  let best = 0
  for (let round = 0; round < 5; round++) {
    const start = performance.now()
    for (let i = 0; i < OPS; i++) call(i)
    best = Math.max(best, (OPS / (performance.now() - start)) * 1000)
  }
  return Math.round(best)
}

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1]
const heap = () => (globalThis.gc(), globalThis.gc(), process.memoryUsage().heapUsed)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const INSTANCES = 250
const quiet = { info() {}, warn() {}, error() {} }
const name = (i) => `screen-${i}`
const data = (arm, i) => ({
  layout: arm,
  trialDays: 7,
  items: Array.from({ length: 40 }, (_, k) => ({
    id: `item-${i}-${k}`,
    title: `Title number ${k} for ${arm}`,
    on: true,
  })),
})
const IDS = 1 << 16
const uuid = (n) => `7c9e6679-7425-40de-944b-${n.toString(16).padStart(12, '0')}`
const ids = Array.from({ length: IDS }, (_, n) => uuid(n))
const otherIds = Array.from({ length: IDS }, (_, n) => `användare-${uuid(n)}`)

async function measure() {
  if (typeof globalThis.gc !== 'function') throw new Error('run it with node --expose-gc')
  const { OpenChameleon, file } = await import('openchameleon')
  const dir = mkdtempSync(join(tmpdir(), 'openchameleon-bench-'))
  const storage = file({ dir })
  const draftStorage = file({ dir: mkdtempSync(join(dir, 'draft-')) })
  for (const [store, activate] of [
    [storage, true],
    [draftStorage, false],
  ]) {
    for (let i = 0; i < INSTANCES; i++) {
      const handle = await OpenChameleon.manage(name(i), { storage: store, logger: quiet })
      const locale = (arm) => ({ 'es-MX': { layout: `${arm}-es` } })
      await handle.createExperiment(
        { name: 'exp-1' },
        { name: 'control', data: data('classic', i), locales: locale('classic') },
        [{ name: 'b', data: data('modern', i), locales: locale('modern') }],
        [50, 50],
      )
      if (activate) await handle.activateExperiment({ name: 'exp-1' })
    }
  }

  let exposures = 0
  const create = (options) =>
    OpenChameleon.create({ storage, logger: quiet, onExposure: () => void exposures++, ...options })
  const instancesOf = (runtime) =>
    Array.from({ length: INSTANCES }, (_, i) =>
      runtime.getInstance(name(i), { default: data('classic', i) }),
    )

  const starts = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    const runtime = await create()
    starts.push(performance.now() - start)
    await runtime.close()
  }

  const before = heap()
  const runtime = await create()
  const held = instancesOf(runtime)
  for (const instance of held) instance.getVariation('warm')
  // The default objects belong to the caller, so they are taken out of the library's share.
  const defaultsBefore = heap()
  const defaults = Array.from({ length: INSTANCES }, (_, i) => data('classic', i))
  const defaultsBytes = heap() - defaultsBefore
  const heapKb = Math.round((defaultsBefore - before - defaultsBytes) / INSTANCES / 1024)
  if (defaults.length !== INSTANCES) throw new Error('unreachable')

  const refreshes = []
  let listed = 0
  const timed = await create({
    storage: {
      capabilities: storage.capabilities,
      read: storage.read.bind(storage),
      write: storage.write.bind(storage),
      list: (...args) => ((listed = performance.now()), storage.list(...args)),
    },
    refreshIntervalMs: 20,
    onRefresh: () => void refreshes.push(performance.now() - listed),
  })
  while (refreshes.length < 25) await sleep(20)
  await timed.close()

  const withoutExposure = await create({ onExposure: undefined })
  const drafts = await create({ storage: draftStorage })
  const forced = { force: { experiment: 'exp-1', variation: 'b' } }
  const spanish = { locale: 'es-MX' }
  const sets = {
    live: held,
    quiet: instancesOf(withoutExposure),
    draft: instancesOf(drafts),
  }
  const cases = [
    ['a live experiment', 'live', (x, i) => x.getVariation(ids[i & (IDS - 1)])],
    ['with a locale', 'live', (x, i) => x.getVariation(ids[i & (IDS - 1)], spanish)],
    ['an id that is not ASCII', 'live', (x, i) => x.getVariation(otherIds[i & (IDS - 1)])],
    ['no `onExposure`', 'quiet', (x, i) => x.getVariation(ids[i & (IDS - 1)])],
    ['no live experiment', 'draft', (x, i) => x.getVariation(ids[i & (IDS - 1)])],
    ['an invalid id', 'live', (x) => x.getVariation('')],
    ['a forced view', 'live', (x, i) => x.getVariation(ids[i & (IDS - 1)], forced)],
  ]
  const calls = cases.map(([label, set, call]) => {
    const list = sets[set]
    const only = list[0]
    const row = {
      name: label,
      one: rate((i) => call(only, i)),
      many: rate((i) => call(list[i % INSTANCES], i)),
    }
    console.log(`${label}: ${whole(row.one)} and ${whole(row.many)} calls per second`)
    return row
  })
  await Promise.all([runtime, withoutExposure, drafts].map((held) => held.close()))
  rmSync(dir, { recursive: true })

  const git = (...args) => execFileSync('git', args, { cwd: at('.'), encoding: 'utf8' }).trim()
  const results = {
    date: new Date().toISOString().slice(0, 10),
    commit: git('rev-parse', '--short', 'HEAD'),
    node: process.versions.node,
    cpu: cpus()[0].model,
    calls,
    instances: {
      startMs: Math.round(median(starts)),
      refreshMs: Number(median(refreshes).toFixed(1)),
      heapKb,
    },
  }
  writeFileSync(RESULTS, `${JSON.stringify(results, null, 2)}\n`)
  for (const path of TABLES) writeFileSync(at(path), withTable(path, render(results)))
  console.log(results.instances)
}

if (process.argv.includes('--check')) check()
else await measure()
