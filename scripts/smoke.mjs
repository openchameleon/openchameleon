// ESM-first package smoke test. Loads every BUILT package *by name* (the root package.json links the
// three workspace packages, so Node resolves each through its own exports map, as a consumer would)
// under BOTH `import` and `require`, so a broken exports map, a missing build or a CJS-interop bug
// fails CI instead of shipping. Run after `pnpm build`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, URL } from 'node:url'

const require = createRequire(import.meta.url)

const names = [
  'openchameleon',
  'openchameleon/adapter-kit',
  'openchameleon/testing',
  '@openchameleon/s3',
  '@openchameleon/cli',
]

for (const name of names) {
  const esm = await import(name).catch((error) => assert.fail(`import('${name}') failed: ${error}`))
  assert.equal(typeof esm, 'object', `import('${name}') should give a module`)
  let cjs
  try {
    cjs = require(name)
  } catch (error) {
    assert.fail(`require('${name}') failed: ${error}`)
  }
  assert.equal(typeof cjs, 'object', `require('${name}') should give a module`)
}

const esm = await import('openchameleon')
const cjs = require('openchameleon')
assert.equal(typeof esm.resolveVariation, 'function', 'ESM import should expose resolveVariation()')
assert.equal(typeof esm.N_BUCKETS, 'number', 'ESM import should expose N_BUCKETS')
assert.equal(
  typeof cjs.resolveVariation,
  'function',
  'CJS require should expose resolveVariation()',
)

// The adapter entry loads by name and its helpers work in both module systems.
const kitEsm = await import('openchameleon/adapter-kit')
const kitCjs = require('openchameleon/adapter-kit')
for (const kit of [kitEsm, kitCjs]) {
  assert.equal(typeof kit.instanceKey, 'function', 'adapter-kit should expose instanceKey()')
  assert.equal(kit.instanceKey('paywall'), 'paywall.json')
  assert.equal(kit.instanceNameFromKey('paywall.json'), 'paywall')
  assert.equal(kit.instanceNameFromKey('.openchameleon-init'), null)
  assert.deepEqual(kit.storageFailure('conflict'), { ok: false, kind: 'conflict' })
}

// The testing entry loads by name and its suite and probe work in both module systems.
const testingEsm = await import('openchameleon/testing')
const testingCjs = require('openchameleon/testing')
for (const testing of [testingEsm, testingCjs]) {
  assert.equal(
    typeof testing.conformanceChecks,
    'function',
    'testing should expose conformanceChecks()',
  )
  assert.equal(
    typeof testing.probeStaleWrite,
    'function',
    'testing should expose probeStaleWrite()',
  )
  assert.equal(
    testing.conformanceChecks(() => assert.fail('factory is only called by run()')).length > 10,
    true,
  )
}

// The S3 adapter loads by name in both module systems, builds an adapter without any AWS call, and
// refuses `region` and `client` together.
const s3Esm = await import('@openchameleon/s3')
const s3Cjs = require('@openchameleon/s3')
for (const mod of [s3Esm, s3Cjs]) {
  assert.deepEqual(
    Object.keys(mod).sort(),
    ['s3', 's3Reader'],
    '@openchameleon/s3 should export only s3() and s3Reader()',
  )
  const adapter = mod.s3({ bucket: 'smoke', prefix: 'docs', region: 'us-east-1' })
  assert.deepEqual(adapter.capabilities, { conditionalWrites: true })
  assert.throws(() => mod.s3({ bucket: 'smoke', region: 'us-east-1', client: {} }), TypeError)
  assert.deepEqual(Object.keys(mod.s3Reader({ bucket: 'smoke' })).sort(), ['list', 'read'])
}

// The CLI loads by name in both module systems and exports its `run`; its executable is built.
const cliEsm = await import('@openchameleon/cli')
const cliCjs = require('@openchameleon/cli')
for (const mod of [cliEsm, cliCjs]) {
  assert.deepEqual(Object.keys(mod), ['run'], '@openchameleon/cli should export only run()')
  assert.equal(typeof mod.run, 'function')
}
assert.equal(
  existsSync(new URL('../packages/cli/dist/bin.js', import.meta.url)),
  true,
  'the CLI executable dist/bin.js should be built',
)

// The built artifact actually runs, and the half-open range semantics survive the build.
const table = [
  { variation: 'control', start: 0, end: 5000 },
  { variation: 'treatment', start: 5000, end: 10000 },
]
assert.equal(esm.resolveVariation(table, 0), 'control')
assert.equal(esm.resolveVariation(table, 4999), 'control')
assert.equal(esm.resolveVariation(table, 5000), 'treatment')

// The package README's first example runs as a reader would paste it, and prints what the README shows: the
// first `ts` block, and the `text` block that is the next fence after it.
const readme = readFileSync(
  new URL('../packages/openchameleon/README.md', import.meta.url),
  'utf8',
).replaceAll('\r\n', '\n')
const example = /^```ts\n([\s\S]*?)^```\n[\s\S]*?^```(\w*)\n([\s\S]*?)^```$/m.exec(readme)
assert.equal(
  example?.[2],
  'text',
  'the first ts block of the package README needs its output after it',
)
const printed = execFileSync(process.execPath, ['--input-type=module'], {
  input: example[1],
  cwd: fileURLToPath(new URL('..', import.meta.url)), // the package is resolved from here, by name
  encoding: 'utf8',
  timeout: 60_000,
})
assert.equal(printed, example[3], 'the first example of the package README prints something else')

console.log(`smoke: ESM + CJS resolution OK for ${names.join(', ')}; the README example runs`)
