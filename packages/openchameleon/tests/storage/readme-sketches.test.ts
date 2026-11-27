import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { instanceKey, type IStorageAdapter } from '@/storage/adapter-kit.js'
import { conformanceChecks } from '@/testing/index.js'

// The two adapter sketches in the storage README are what adapter authors copy. This test extracts
// them by heading, runs them, and holds them to the conformance suite and to the behaviours the
// README promises that the suite does not reach. The sketches run with their types erased (vitest
// strips types and does not check them), so a type error in a sketch does not fail this test.

const README = fileURLToPath(new URL('../../src/storage/README.md', import.meta.url))
const ADAPTER_KIT = pathToFileURL(
  fileURLToPath(new URL('../../src/storage/adapter-kit.ts', import.meta.url)),
).href

/** The first `ts` fence under the given `###` heading, up to the next heading. */
function sketchUnder(readme: string, heading: string): string {
  const lines = readme.split('\n')
  const start = lines.findIndex((line) => line.trim() === `### ${heading}`)
  if (start < 0) throw new Error(`the storage README has no "### ${heading}" heading`)
  const end = lines.findIndex((line, index) => index > start && /^#{1,6} /.test(line))
  const section = lines.slice(start + 1, end < 0 ? lines.length : end)
  const open = section.findIndex((line) => /^```ts\s*$/.test(line))
  if (open < 0) throw new Error(`no \`\`\`ts fence under the heading "${heading}"`)
  const close = section.findIndex((line, index) => index > open && /^```\s*$/.test(line))
  if (close < 0) throw new Error(`the \`\`\`ts fence under "${heading}" is never closed`)
  return section.slice(open + 1, close).join('\n') + '\n'
}

interface Stored {
  bytes: Uint8Array
  version: string
}

/** A small in-memory key-value client in the shape the prefixed sketch documents. */
class MemoryClient {
  readonly objects = new Map<string, Stored>()
  calls = 0
  /** When true, `list` ignores its argument and returns every key, as a careless store may. */
  listIgnoresPrefix = false
  /** The most bytes `get` ever handed over in one answer. */
  largestAnswer = 0
  private counter = 0

  async get(key: string, limit: number): Promise<Stored | undefined> {
    this.calls += 1
    const found = this.objects.get(key)
    if (found === undefined) return undefined
    const bytes = found.bytes.slice(0, limit)
    this.largestAnswer = Math.max(this.largestAnswer, bytes.length)
    return { bytes, version: found.version }
  }
  async putIfAbsent(key: string, bytes: Uint8Array): Promise<string | undefined> {
    this.calls += 1
    return this.objects.has(key) ? undefined : this.put(key, bytes)
  }
  async putIfVersion(key: string, bytes: Uint8Array, version: string): Promise<string | undefined> {
    this.calls += 1
    return this.objects.get(key)?.version === version ? this.put(key, bytes) : undefined
  }
  async list(keyPrefix: string): Promise<{ key: string; version: string }[]> {
    this.calls += 1
    return [...this.objects]
      .filter(([key]) => this.listIgnoresPrefix || key.startsWith(keyPrefix))
      .map(([key, { version }]) => ({ key, version }))
  }
  private put(key: string, bytes: Uint8Array): string {
    this.counter += 1
    const version = `v${this.counter}`
    this.objects.set(key, { bytes, version })
    return version
  }
}

type Minimal = () => IStorageAdapter
type Prefixed = (client: MemoryClient, options: { prefix?: string }) => IStorageAdapter

let folder: string
let minimalAdapter: Minimal
let prefixedAdapter: Prefixed

beforeAll(async () => {
  const readme = await readFile(README, 'utf8')
  const minimal = sketchUnder(readme, 'A minimal adapter')
  const prefixed = sketchUnder(readme, 'An adapter with a prefix')
  folder = await mkdtemp(join(tmpdir(), 'oc-readme-sketch-'))
  const load = async (name: string, source: string, exported: string): Promise<unknown> => {
    const path = join(folder, `${name}.ts`)
    const code = source.replaceAll("'openchameleon/adapter-kit'", JSON.stringify(ADAPTER_KIT))
    await writeFile(path, `${code}\nexport { ${exported} }\n`)
    return ((await import(/* @vite-ignore */ pathToFileURL(path).href)) as Record<string, unknown>)[
      exported
    ]
  }
  minimalAdapter = (await load('minimal', minimal, 'memoryAdapter')) as Minimal
  prefixedAdapter = (await load('prefixed', prefixed, 'prefixedAdapter')) as Prefixed
})

afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true })
})

const key = instanceKey('paywall') as string

describe('the README sketch "A minimal adapter"', () => {
  for (const check of conformanceChecks(() => ({ adapter: minimalAdapter() }))) {
    it(`passes the conformance check: ${check.name}`, () => check.run())
  }

  it('answers failed for a maxBytes that is not a positive whole number', async () => {
    const adapter = minimalAdapter()
    await adapter.write(key, new Uint8Array(4))
    for (const maxBytes of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const result = await adapter.read(key, { maxBytes })
      expect(result, `maxBytes ${maxBytes}`).toMatchObject({ ok: false, kind: 'failed' })
    }
  })

  it("lists only the keys that start with the asked prefix for list('a')", async () => {
    const adapter = minimalAdapter()
    for (const name of ['alpha', 'abacus', 'beta']) {
      await adapter.write(instanceKey(name) as string, new Uint8Array(1))
    }
    const listed = await adapter.list('a')
    expect(listed.ok && listed.entries.map((entry) => entry.key).sort()).toEqual([
      'abacus.json',
      'alpha.json',
    ])
  })

  it('answers tooLarge for an object far over maxBytes', async () => {
    const adapter = minimalAdapter()
    await adapter.write(key, new Uint8Array(1024 * 1024))
    expect(await adapter.read(key, { maxBytes: 1024 })).toMatchObject({
      ok: false,
      kind: 'tooLarge',
    })
  })
})

describe('the README sketch "An adapter with a prefix"', () => {
  for (const prefix of ['prod', 'prod/', '']) {
    describe(`with prefix '${prefix}'`, () => {
      for (const check of conformanceChecks(() => ({
        adapter: prefixedAdapter(new MemoryClient(), { prefix }),
      }))) {
        it(`passes the conformance check: ${check.name}`, () => check.run())
      }

      it('answers failed for a bad maxBytes without touching the client', async () => {
        const client = new MemoryClient()
        const adapter = prefixedAdapter(client, { prefix })
        for (const maxBytes of [Number.NaN, 0]) {
          const result = await adapter.read(key, { maxBytes })
          expect(result, `maxBytes ${maxBytes}`).toMatchObject({ ok: false, kind: 'failed' })
        }
        expect(client.calls).toBe(0)
      })

      it('answers tooLarge without the client handing over more than maxBytes + 1 bytes', async () => {
        const client = new MemoryClient()
        const adapter = prefixedAdapter(client, { prefix })
        await adapter.write(key, new Uint8Array(1024 * 1024))
        const result = await adapter.read(key, { maxBytes: 1024 })
        expect(result).toMatchObject({ ok: false, kind: 'tooLarge' })
        expect(client.largestAnswer).toBeGreaterThan(0)
        expect(client.largestAnswer).toBeLessThanOrEqual(1024 + 1)
      })
    })
  }

  it("keeps documents under 'prod/' and lists them relative to the root", async () => {
    const client = new MemoryClient()
    const bytes = new Uint8Array(1)
    await client.putIfAbsent('prod/a.json', bytes)
    await client.putIfAbsent('prod/sub/d.json', bytes)
    await client.putIfAbsent('other/c.json', bytes)
    const adapter = prefixedAdapter(client, { prefix: 'prod' })
    await adapter.write(key, bytes)
    expect(client.objects.has('prod/paywall.json')).toBe(true)
    const listed = await adapter.list('')
    expect(listed.ok && listed.entries.map((entry) => entry.key).sort()).toEqual([
      'a.json',
      'paywall.json',
    ])
    expect(await adapter.read('prod/paywall.json', { maxBytes: 10 })).toMatchObject({
      ok: false,
      kind: 'failed',
    })
  })

  it('drops keys outside the root and nested keys when the store ignores the prefix it is asked for', async () => {
    const client = new MemoryClient()
    const bytes = new Uint8Array(1)
    await client.putIfAbsent('prod/a.json', bytes)
    await client.putIfAbsent('prod/sub/d.json', bytes)
    await client.putIfAbsent('other/c.json', bytes)
    // Outside the root, but its tail after the prefix's length reads as an instance document.
    await client.putIfAbsent('zzzzzc.json', bytes)
    await client.putIfAbsent('prod/b.json', bytes)
    client.listIgnoresPrefix = true
    const adapter = prefixedAdapter(client, { prefix: 'prod' })
    const expected: Record<string, string[]> = { '': ['a.json', 'b.json'], a: ['a.json'] }
    for (const [listPrefix, keys] of Object.entries(expected)) {
      const listed = await adapter.list(listPrefix)
      expect(
        listed.ok && listed.entries.map((entry) => entry.key).sort(),
        `list('${listPrefix}')`,
      ).toEqual(keys)
    }
  })

  it("lists only the keys that start with the asked prefix for list('a'), relative to the root", async () => {
    const client = new MemoryClient()
    const bytes = new Uint8Array(1)
    for (const name of ['prod/a.json', 'prod/ab.json', 'prod/b.json', 'other/a.json']) {
      await client.putIfAbsent(name, bytes)
    }
    const adapter = prefixedAdapter(client, { prefix: 'prod' })
    const listed = await adapter.list('a')
    expect(listed.ok && listed.entries.map((entry) => entry.key).sort()).toEqual([
      'a.json',
      'ab.json',
    ])
  })

  it('answers failed for a write of a key it does not own, without touching the client', async () => {
    const client = new MemoryClient()
    const adapter = prefixedAdapter(client, { prefix: 'prod' })
    for (const bad of ['prod/paywall.json', 'Paywall.json', 'notes.txt']) {
      const result = await adapter.write(bad, new Uint8Array(1))
      expect(result, `write ${bad}`).toMatchObject({ ok: false, kind: 'failed' })
    }
    expect(client.calls).toBe(0)
  })
})

describe('the sketch extraction', () => {
  it('names the heading when a sketch is missing', () => {
    expect(() => sketchUnder('# x\n\n### Other\n', 'A minimal adapter')).toThrow(
      'no "### A minimal adapter" heading',
    )
    expect(() => sketchUnder('### A minimal adapter\n\ntext\n', 'A minimal adapter')).toThrow(
      'no ```ts fence under the heading "A minimal adapter"',
    )
    expect(() =>
      sketchUnder('### A minimal adapter\n```ts\ncode\n### Next\n', 'A minimal adapter'),
    ).toThrow('is never closed')
  })
})
