import { describe, expect, it } from 'vitest'
import { probeKey, type IStorageAdapter } from '@/storage/adapter-kit.js'
import { conformanceChecks, probeStaleWrite } from '@/testing/index.js'
import {
  memoryAdapter,
  type MemoryAdapterFlaws,
  type MemoryAdapterOptions,
} from '../helpers/memory-adapter.js'

const factoryFor = (flaws?: MemoryAdapterFlaws, options?: MemoryAdapterOptions) => () => ({
  adapter: memoryAdapter(flaws, options),
})

const BAD_LIMIT_CHECK =
  'read with a maxBytes that is not a positive whole number, or without options, answers failed'
const UNCHANGED_FIRST_CHECK =
  'read of an object over maxBytes with ifNoneMatch equal to its listed version answers unchanged'
const OTHER_VERSION_CHECK =
  'read of an object over maxBytes with an ifNoneMatch that is not its listed version answers tooLarge'

/** Run every check against an adapter with the given flaws; the names of the checks that failed. */
async function failedChecks(
  flaws: MemoryAdapterFlaws,
  options?: MemoryAdapterOptions,
): Promise<Map<string, string>> {
  const failed = new Map<string, string>()
  for (const check of conformanceChecks(factoryFor(flaws, options))) {
    await check.run().catch((error: Error) => failed.set(check.name, error.message))
  }
  return failed
}

describe('the reference adapter', () => {
  for (const check of conformanceChecks(factoryFor())) {
    it(check.name, check.run)
  }
})

describe('an adapter whose versions count up per key', () => {
  it('passes every check: two keys may hold the same version', async () => {
    expect([...(await failedChecks({}, { versions: 'perKey' }))]).toEqual([])
  })
})

describe('the suite', () => {
  it('has distinct check names', () => {
    const names = conformanceChecks(factoryFor()).map((check) => check.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('asks the factory for a fresh store per check and cleans up after each', async () => {
    let made = 0
    let cleaned = 0
    const checks = conformanceChecks(() => {
      made += 1
      return {
        adapter: memoryAdapter(),
        cleanup: async () => {
          cleaned += 1
        },
      }
    })
    for (const check of checks) await check.run()
    expect(made).toBe(checks.length)
    expect(cleaned).toBe(checks.length)
  })

  it('cleans up when a check fails', async () => {
    let cleaned = 0
    const checks = conformanceChecks(() => ({
      adapter: memoryAdapter({ ignoreIfMatch: true }),
      cleanup: () => {
        cleaned += 1
      },
    }))
    const stale = checks.find((check) => check.name.startsWith('write with a superseded version'))
    await expect(stale?.run()).rejects.toThrow()
    expect(cleaned).toBe(1)
  })

  it('reports a thrown adapter error as a failed check, naming the check', async () => {
    const adapter = memoryAdapter()
    const throwing = { ...adapter, read: () => Promise.reject(new Error('boom')) }
    const checks = conformanceChecks(() => ({ adapter: throwing }))
    const first = checks.find((check) => check.name.startsWith('read of a missing key'))
    await expect(first?.run()).rejects.toThrow(/read of a missing key.*threw.*boom/)
  })

  it('uses only keys relative to the root: no key it passes carries a folder or prefix', async () => {
    const seen = new Set<string>()
    const spy = (): IStorageAdapter => {
      const inner = memoryAdapter()
      return {
        capabilities: inner.capabilities,
        read: (key, options) => (seen.add(key), inner.read(key, options)),
        write: (key, bytes, ifMatch) => (seen.add(key), inner.write(key, bytes, ifMatch)),
        list: (prefix) => (seen.add(prefix), inner.list(prefix)),
      }
    }
    for (const check of conformanceChecks(() => ({ adapter: spy() }))) await check.run()
    expect(seen.size).toBeGreaterThan(5)
    for (const key of seen) expect(key).not.toContain('/')
  })
})

describe('a last-write-wins adapter (ignores ifMatch)', () => {
  it('fails the stale-write checks and the probe', async () => {
    const failed = await failedChecks({ ignoreIfMatch: true })
    expect([...failed.keys()]).toEqual(
      expect.arrayContaining([
        'create on an existing key answers conflict and leaves the bytes unchanged',
        'write with a superseded version answers conflict and leaves the bytes unchanged',
        'write with ifMatch to a key that does not exist answers conflict, not notFound',
        'the stale-write probe passes',
      ]),
    )
    expect(failed.get('the stale-write probe passes')).toMatch(/superseded version succeeded/)
    expect(
      failed.get('write with a superseded version answers conflict and leaves the bytes unchanged'),
    ).toMatch(/expected failure 'conflict'.*returned success/)
  })

  it('makes the probe report staleWriteAccepted and touches only the probe key', async () => {
    const adapter = memoryAdapter({ ignoreIfMatch: true })
    expect(await probeStaleWrite(adapter)).toMatchObject({
      ok: false,
      problem: 'staleWriteAccepted',
    })
    const read = await adapter.read(probeKey(), { maxBytes: 1000 })
    expect(read.ok).toBe(true)
  })
})

describe('an adapter that declares conditionalWrites: false', () => {
  it('fails its declaration and the conditional-write checks, saying writes would be refused', async () => {
    const failed = await failedChecks({ declareNoConditionalWrites: true })
    expect([...failed.keys()]).toEqual(
      expect.arrayContaining([
        'declares conditional writes',
        'create on an existing key answers conflict and leaves the bytes unchanged',
        'write with a superseded version answers conflict and leaves the bytes unchanged',
        'the stale-write probe passes',
      ]),
    )
    expect(failed.get('declares conditional writes')).toMatch(/management writes .* refused/)
    expect(failed.get('the stale-write probe passes')).toMatch(/management writes .* refused/)
    expect(failed.has('read of a missing key answers notFound')).toBe(false)
  })

  it('makes the probe report it without writing anything', async () => {
    const adapter = memoryAdapter({ declareNoConditionalWrites: true })
    const result = await probeStaleWrite(adapter)
    expect(result).toMatchObject({ ok: false, problem: 'conditionalWritesDeclaredOff' })
    expect(await adapter.list('')).toEqual({ ok: true, entries: [] })
    expect(await adapter.read(probeKey(), { maxBytes: 10 })).toEqual({
      ok: false,
      kind: 'notFound',
    })
  })
})

describe('other broken adapters', () => {
  it('stale versions from list fail the list check and the unchanged-first check', async () => {
    const failed = await failedChecks({ staleListVersions: true })
    expect([...failed.keys()]).toEqual([
      UNCHANGED_FIRST_CHECK,
      'list returns every instance document with the version a read returns',
    ])
  })

  it('ignoring maxBytes fails both size checks and the other-version check', async () => {
    const failed = await failedChecks({ ignoreMaxBytes: true })
    expect([...failed.keys()]).toEqual([
      'read with maxBytes below the length answers tooLarge, and at exactly the length answers found',
      'read with maxBytes far below the length answers tooLarge',
      OTHER_VERSION_CHECK,
    ])
  })

  it('answering failed far over the limit fails only the far-under check', async () => {
    const failed = await failedChecks({ failFarOverMaxBytes: true })
    expect([...failed.keys()]).toEqual(['read with maxBytes far below the length answers tooLarge'])
    expect(failed.get('read with maxBytes far below the length answers tooLarge')).toMatch(
      /expected failure 'tooLarge' at maxBytes 1, but the adapter returned failure 'failed'/,
    )
  })

  it('accepting a bad maxBytes or no options fails the bad-limit check', async () => {
    const failed = await failedChecks({ acceptBadMaxBytes: true })
    expect([...failed.keys()]).toEqual([BAD_LIMIT_CHECK])
    expect(failed.get(BAD_LIMIT_CHECK)).toMatch(/expected failure 'failed' for maxBytes NaN/)
  })

  it('throwing for a read with no options fails the bad-limit check', async () => {
    const failed = await failedChecks({ throwWithoutOptions: true })
    expect([...failed.keys()]).toEqual([BAD_LIMIT_CHECK])
    expect(failed.get(BAD_LIMIT_CHECK)).toMatch(/threw instead of returning a result: no options/)
  })

  it('refusing for size before comparing the version fails the unchanged-first check', async () => {
    const failed = await failedChecks({ sizeBeforeVersion: true })
    expect([...failed.keys()]).toEqual([UNCHANGED_FIRST_CHECK])
    expect(failed.get(UNCHANGED_FIRST_CHECK)).toMatch(
      /expected unchanged with no bytes, before tooLarge.*returned failure 'tooLarge'/,
    )
  })

  it('answering unchanged for any ifNoneMatch over the cap fails the other-version check', async () => {
    const failed = await failedChecks({ unchangedForAnyVersionOverCap: true })
    expect([...failed.keys()]).toEqual([OTHER_VERSION_CHECK])
    expect(failed.get(OTHER_VERSION_CHECK)).toMatch(
      /expected failure 'tooLarge' for a version that is not the one listed.*returned unchanged/,
    )
  })

  it('ignoring ifNoneMatch fails both unchanged checks', async () => {
    const failed = await failedChecks({ ignoreIfNoneMatch: true })
    expect([...failed.keys()]).toEqual([
      'read with ifNoneMatch equal to the version answers unchanged, with no bytes',
      UNCHANGED_FIRST_CHECK,
    ])
  })
})

describe('an adapter whose compare-and-set is not atomic', () => {
  it('fails the race checks, and the correct adapter passes them', async () => {
    const failed = await failedChecks({ nonAtomicCompareAndSet: true })
    expect([...failed.keys()]).toEqual([
      'two writes with the same version started together: exactly one succeeds, the other conflicts',
      'two creates of the same missing key started together: exactly one succeeds, the other conflicts',
    ])
    expect(
      failed.get(
        'two writes with the same version started together: exactly one succeeds, the other conflicts',
      ),
    ).toMatch(/exactly one success and one conflict.*success.*and success/)
    const correct = await failedChecks({})
    expect(correct.size).toBe(0)
  })
})

describe('probeStaleWrite', () => {
  it('passes for three probes started together on one correct adapter', async () => {
    const adapter = memoryAdapter()
    const results = await Promise.all([
      probeStaleWrite(adapter),
      probeStaleWrite(adapter),
      probeStaleWrite(adapter),
    ])
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }])
  })

  it('still fails for probes started together on an adapter that ignores ifMatch', async () => {
    const adapter = memoryAdapter({ ignoreIfMatch: true })
    const results = await Promise.all([probeStaleWrite(adapter), probeStaleWrite(adapter)])
    for (const result of results) {
      expect(result).toMatchObject({ ok: false, problem: 'staleWriteAccepted' })
    }
  })

  it('reports an adapter with no capabilities instead of throwing', async () => {
    const broken = { ...memoryAdapter(), capabilities: undefined } as unknown as IStorageAdapter
    expect(await probeStaleWrite(broken)).toMatchObject({
      ok: false,
      problem: 'adapterFailed',
      failure: 'failed',
    })
  })

  it('passes on a correct adapter, reuses an existing probe object and writes only the probe key', async () => {
    const adapter = memoryAdapter()
    expect(await probeStaleWrite(adapter)).toEqual({ ok: true })
    expect(await probeStaleWrite(adapter)).toEqual({ ok: true })
    const writes: string[] = []
    const spy = {
      ...adapter,
      write: (key: string, ...rest: [Uint8Array, string?]) => {
        writes.push(key)
        return adapter.write(key, ...rest)
      },
    }
    await probeStaleWrite(spy)
    expect(new Set(writes)).toEqual(new Set([probeKey()]))
  })

  it('reports the adapter failure kind instead of throwing', async () => {
    const denied = {
      ...memoryAdapter(),
      read: () => Promise.resolve({ ok: false as const, kind: 'accessDenied' as const }),
    }
    expect(await probeStaleWrite(denied)).toMatchObject({
      ok: false,
      problem: 'adapterFailed',
      failure: 'accessDenied',
    })
    const throwing = { ...memoryAdapter(), read: () => Promise.reject(new Error('down')) }
    expect(await probeStaleWrite(throwing)).toMatchObject({
      ok: false,
      problem: 'adapterFailed',
      failure: 'failed',
    })
  })

  it('reports an adapter that refuses a write with the current version', async () => {
    const base = memoryAdapter()
    const refusing = {
      ...base,
      write: (key: string, bytes: Uint8Array, ifMatch?: string) =>
        ifMatch === undefined
          ? base.write(key, bytes)
          : Promise.resolve({ ok: false as const, kind: 'conflict' as const }),
    }
    expect(await probeStaleWrite(refusing)).toMatchObject({
      ok: false,
      problem: 'unexpectedResult',
    })
  })
})
