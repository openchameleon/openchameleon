import {
  instanceKey,
  probeKey,
  type IStorageAdapter,
  type ListResult,
  type ReadResult,
  type WriteResult,
} from '../storage/adapter-kit.js'
import { probeStaleWrite } from './probe.js'

/**
 * A fresh, empty store for one check: the adapter and how to clean up. The adapter owns its root
 * (a folder, a bucket and prefix), so the checks use keys relative to it and its root must be empty.
 */
export interface AdapterHarness {
  readonly adapter: IStorageAdapter
  /** Called after the check, pass or fail. Remove whatever the factory created. */
  readonly cleanup?: () => void | Promise<void>
}

/** Makes a new empty store each time it is called. */
export type AdapterFactory = () => AdapterHarness | Promise<AdapterHarness>

/** One named check. `run` rejects with an `Error` that says what failed. */
export interface ConformanceCheck {
  readonly name: string
  run(): Promise<void>
}

class CheckFailure extends Error {}

const MAX = 1024 * 1024
const encoder = new TextEncoder()

function describe(result: ReadResult | WriteResult | ListResult): string {
  if (!result.ok) return `failure '${result.kind}'`
  if ('status' in result) {
    return result.status === 'found'
      ? `found (${result.bytes.length} bytes, version ${JSON.stringify(shorten(result.version))})`
      : `unchanged (version ${JSON.stringify(shorten(result.version))})`
  }
  if ('entries' in result) return `listing of ${result.entries.length} entries`
  return `success (version ${JSON.stringify(shorten(result.version))})`
}

function shorten(text: string): string {
  return text.length > 60 ? `${text.slice(0, 60)}...` : text
}

function expectThat(condition: boolean, expected: string, got: string): void {
  if (!condition) throw new CheckFailure(`expected ${expected}, but the adapter returned ${got}`)
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

/** Write a new object and return its version, failing the check if the adapter refuses. */
async function create(adapter: IStorageAdapter, key: string, bytes: Uint8Array): Promise<string> {
  const result = await adapter.write(key, bytes)
  if (!result.ok) {
    throw new CheckFailure(
      `expected a create on an empty key to succeed, but the adapter returned ${describe(result)}`,
    )
  }
  return result.version
}

async function expectFound(
  adapter: IStorageAdapter,
  key: string,
  bytes: Uint8Array,
  version: string | undefined,
  what: string,
): Promise<string> {
  const result = await adapter.read(key, { maxBytes: MAX })
  expectThat(
    result.ok && result.status === 'found' && sameBytes(result.bytes, bytes),
    `${what}: a read to return the stored bytes`,
    describe(result),
  )
  if (!result.ok || result.status !== 'found') throw new CheckFailure('unreachable')
  if (version !== undefined) {
    expectThat(
      result.version === version,
      `${what}: version ${JSON.stringify(shorten(version))}`,
      describe(result),
    )
  }
  return result.version
}

/** Of two writes started together, exactly one won, and the store holds the winner's bytes. */
async function expectOneWinner(
  adapter: IStorageAdapter,
  key: string,
  results: readonly [WriteResult, WriteResult],
  bytes: readonly [Uint8Array, Uint8Array],
): Promise<void> {
  const winners = results.filter((result) => result.ok).length
  const conflicts = results.filter((result) => !result.ok && result.kind === 'conflict').length
  expectThat(
    winners === 1 && conflicts === 1,
    'exactly one success and one conflict',
    results.map(describe).join(' and '),
  )
  const winner = results[0].ok ? 0 : 1
  const won = results[winner]
  if (won === undefined || !won.ok) throw new CheckFailure('unreachable')
  await expectFound(adapter, key, bytes[winner] ?? new Uint8Array(0), won.version, 'after the race')
}

function requireConditionalWrites(adapter: IStorageAdapter): void {
  if (!adapter.capabilities.conditionalWrites) {
    throw new CheckFailure(
      'the adapter declares conditionalWrites: false, so management writes through it would be refused; this check needs a real compare-and-set',
    )
  }
}

type Body = (adapter: IStorageAdapter) => Promise<void>

function check(factory: AdapterFactory, name: string, body: Body): ConformanceCheck {
  return {
    name,
    async run() {
      const harness = await factory()
      try {
        await body(harness.adapter)
      } catch (error) {
        if (error instanceof CheckFailure)
          throw new Error(`${name}: ${error.message}`, { cause: error })
        const message = error instanceof Error ? error.message : 'a non-Error value'
        throw new Error(`${name}: the adapter threw instead of returning a result: ${message}`, {
          cause: error,
        })
      } finally {
        await harness.cleanup?.()
      }
    },
  }
}

function keyOf(name: string): string {
  const key = instanceKey(name)
  if (key === null) throw new CheckFailure(`internal: bad check name ${name}`)
  return key
}

/**
 * The checks an adapter must pass, in a fixed order, each independent: it asks the factory for its
 * own empty store, exercises it and cleans up. No test runner is involved; run each check inside
 * the runner of your choice and let a rejection fail the test.
 */
export function conformanceChecks(factory: AdapterFactory): ConformanceCheck[] {
  const checks: ConformanceCheck[] = []
  const add = (name: string, body: Body): void => {
    checks.push(check(factory, name, body))
  }

  add('declares conditional writes', async (adapter) => {
    expectThat(
      adapter.capabilities.conditionalWrites === true,
      'capabilities.conditionalWrites to be true, since otherwise management writes through the adapter would be refused',
      `conditionalWrites: ${String(adapter.capabilities.conditionalWrites)}`,
    )
  })

  add('read of a missing key answers notFound', async (adapter) => {
    const result = await adapter.read(keyOf('missing'), { maxBytes: MAX })
    expectThat(!result.ok && result.kind === 'notFound', "failure 'notFound'", describe(result))
  })

  add('create returns a version and read returns the same bytes and version', async (adapter) => {
    const key = keyOf('create')
    const bytes = encoder.encode('{"a":1}')
    const version = await create(adapter, key, bytes)
    expectThat(
      typeof version === 'string' && version !== '',
      'a non-empty version string',
      JSON.stringify(version),
    )
    await expectFound(adapter, key, bytes, version, 'after create')
  })

  add('bytes round-trip exactly, including non-ASCII and every byte value', async (adapter) => {
    const text = encoder.encode('{"label":"café 日本語 🦎"}\n')
    const all = Uint8Array.from({ length: 256 }, (_, index) => index)
    await create(adapter, keyOf('text'), text)
    await create(adapter, keyOf('binary'), all)
    await expectFound(adapter, keyOf('text'), text, undefined, 'non-ASCII text')
    await expectFound(adapter, keyOf('binary'), all, undefined, 'all 256 byte values')
  })

  add('an empty document round-trips', async (adapter) => {
    const key = keyOf('empty')
    await create(adapter, key, new Uint8Array(0))
    await expectFound(adapter, key, new Uint8Array(0), undefined, 'empty document')
  })

  add(
    'read with ifNoneMatch equal to the version answers unchanged, with no bytes',
    async (adapter) => {
      const key = keyOf('inm')
      const version = await create(adapter, key, encoder.encode('{}'))
      const result = await adapter.read(key, { ifNoneMatch: version, maxBytes: MAX })
      expectThat(
        result.ok &&
          result.status === 'unchanged' &&
          result.version === version &&
          !('bytes' in result),
        `unchanged with version ${JSON.stringify(shorten(version))} and no bytes`,
        describe(result),
      )
    },
  )

  add('read with ifNoneMatch that differs from the version answers found', async (adapter) => {
    const key = keyOf('inm-differs')
    const bytes = encoder.encode('{}')
    const version = await create(adapter, key, bytes)
    const result = await adapter.read(key, { ifNoneMatch: `${version}-other`, maxBytes: MAX })
    expectThat(
      result.ok && result.status === 'found' && sameBytes(result.bytes, bytes),
      'found with the stored bytes',
      describe(result),
    )
  })

  add('read with ifNoneMatch of a missing key answers notFound', async (adapter) => {
    const result = await adapter.read(keyOf('inm-missing'), {
      ifNoneMatch: 'some-version',
      maxBytes: MAX,
    })
    expectThat(!result.ok && result.kind === 'notFound', "failure 'notFound'", describe(result))
  })

  add(
    'create on an existing key answers conflict and leaves the bytes unchanged',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('twice')
      const first = encoder.encode('first')
      const version = await create(adapter, key, first)
      const second = await adapter.write(key, encoder.encode('second'))
      expectThat(!second.ok && second.kind === 'conflict', "failure 'conflict'", describe(second))
      await expectFound(adapter, key, first, version, 'after the refused create')
    },
  )

  add(
    'write with the current version succeeds, changes the version and replaces the bytes',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('update')
      const v1 = await create(adapter, key, encoder.encode('one'))
      const next = encoder.encode('two')
      const result = await adapter.write(key, next, v1)
      expectThat(
        result.ok && result.version !== v1,
        'success with a version different from the one given',
        describe(result),
      )
      if (!result.ok) return
      await expectFound(adapter, key, next, result.version, 'after the update')
    },
  )

  add(
    'write with a superseded version answers conflict and leaves the bytes unchanged',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('stale')
      const v1 = await create(adapter, key, encoder.encode('one'))
      const second = await adapter.write(key, encoder.encode('two'), v1)
      expectThat(second.ok, 'the write with the current version to succeed', describe(second))
      if (!second.ok) return
      const stale = await adapter.write(key, encoder.encode('three'), v1)
      expectThat(
        !stale.ok && stale.kind === 'conflict',
        "failure 'conflict' for the superseded version",
        describe(stale),
      )
      await expectFound(
        adapter,
        key,
        encoder.encode('two'),
        second.version,
        'after the refused stale write',
      )
    },
  )

  add(
    'write with ifMatch to a key that does not exist answers conflict, not notFound',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('gone')
      const result = await adapter.write(key, encoder.encode('x'), 'some-version')
      expectThat(!result.ok && result.kind === 'conflict', "failure 'conflict'", describe(result))
      const read = await adapter.read(key, { maxBytes: MAX })
      expectThat(
        !read.ok && read.kind === 'notFound',
        'the key to stay missing after the refused write',
        describe(read),
      )
    },
  )

  add(
    'two writes with the same version started together: exactly one succeeds, the other conflicts',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('race-update')
      const v1 = await create(adapter, key, encoder.encode('base'))
      const a = encoder.encode('writer-a')
      const b = encoder.encode('writer-b')
      const results = await Promise.all([adapter.write(key, a, v1), adapter.write(key, b, v1)])
      await expectOneWinner(adapter, key, results, [a, b])
    },
  )

  add(
    'two creates of the same missing key started together: exactly one succeeds, the other conflicts',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('race-create')
      const a = encoder.encode('writer-a')
      const b = encoder.encode('writer-b')
      const results = await Promise.all([adapter.write(key, a), adapter.write(key, b)])
      await expectOneWinner(adapter, key, results, [a, b])
    },
  )

  add(
    'versions are compared by equality only: identical bytes written again are still accepted',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('same-bytes')
      const bytes = encoder.encode('{"same":true}')
      const v1 = await create(adapter, key, bytes)
      const v2 = await adapter.write(key, bytes, v1)
      expectThat(
        v2.ok,
        'a write of identical bytes with the current version to succeed',
        describe(v2),
      )
      if (!v2.ok) return
      const v3 = await adapter.write(key, encoder.encode('{"same":false}'), v2.version)
      expectThat(
        v3.ok,
        'a write with the version the previous write returned to succeed',
        describe(v3),
      )
    },
  )

  add(
    'read with maxBytes below the length answers tooLarge, and at exactly the length answers found',
    async (adapter) => {
      const key = keyOf('sized')
      const bytes = encoder.encode('0123456789')
      await create(adapter, key, bytes)
      const under = await adapter.read(key, { maxBytes: bytes.length - 1 })
      expectThat(
        !under.ok && under.kind === 'tooLarge',
        `failure 'tooLarge' at maxBytes ${bytes.length - 1}`,
        describe(under),
      )
      const exact = await adapter.read(key, { maxBytes: bytes.length })
      expectThat(
        exact.ok && exact.status === 'found' && sameBytes(exact.bytes, bytes),
        `found at maxBytes ${bytes.length}`,
        describe(exact),
      )
    },
  )

  add('read with maxBytes far below the length answers tooLarge', async (adapter) => {
    const key = keyOf('far-under')
    await create(adapter, key, encoder.encode('0123456789'))
    const result = await adapter.read(key, { maxBytes: 1 })
    expectThat(
      !result.ok && result.kind === 'tooLarge',
      "failure 'tooLarge' at maxBytes 1",
      describe(result),
    )
  })

  add(
    'read with a maxBytes that is not a positive whole number, or without options, answers failed',
    async (adapter) => {
      const key = keyOf('bad-limit')
      const bytes = encoder.encode('{"a":1}')
      const version = await create(adapter, key, bytes)
      const read = adapter.read as (
        key: string,
        options?: unknown,
      ) => ReturnType<typeof adapter.read>
      const calls: [string, unknown][] = [
        ...[Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY].map((maxBytes): [string, unknown] => [
          `maxBytes ${String(maxBytes)}`,
          { maxBytes },
        ]),
        ['no options', undefined],
        ['null options', null],
      ]
      for (const [what, options] of calls) {
        const result = await read.call(adapter, key, options)
        expectThat(
          !result.ok && result.kind === 'failed',
          `failure 'failed' for ${what}`,
          describe(result),
        )
      }
      await expectFound(adapter, key, bytes, version, 'after the refused reads')
    },
  )

  add(
    'read of an object over maxBytes with ifNoneMatch equal to its listed version answers unchanged',
    async (adapter) => {
      const key = keyOf('unchanged-first')
      await create(adapter, key, encoder.encode('0123456789'))
      const maxBytes = 4
      const listing = await adapter.list('', { maxBytes })
      expectThat(listing.ok, 'a listing', describe(listing))
      const listed = listing.ok ? listing.entries.find((entry) => entry.key === key) : undefined
      expectThat(
        listed !== undefined,
        `the listing to hold ${key}`,
        listing.ok ? `keys ${listing.entries.map((entry) => entry.key).join(', ')}` : 'a failure',
      )
      if (listed === undefined) return
      const result = await adapter.read(key, { ifNoneMatch: listed.version, maxBytes })
      expectThat(
        result.ok && result.status === 'unchanged' && !('bytes' in result),
        `unchanged with no bytes, before tooLarge, for the version ${JSON.stringify(shorten(listed.version))} listed at maxBytes ${maxBytes}`,
        describe(result),
      )
    },
  )

  add(
    'read of an object over maxBytes with an ifNoneMatch that is not its listed version answers tooLarge',
    async (adapter) => {
      requireConditionalWrites(adapter)
      const key = keyOf('unchanged-first-other')
      const before = await create(adapter, key, encoder.encode('a'))
      const grown = await adapter.write(key, encoder.encode('0123456789'), before)
      expectThat(grown.ok, 'a write with the current version to succeed', describe(grown))
      const maxBytes = 9
      const listing = await adapter.list('', { maxBytes })
      const listed = listing.ok ? listing.entries.find((entry) => entry.key === key) : undefined
      expectThat(
        listed !== undefined && listed.version !== before,
        `the listing to hold ${key} with a version other than ${JSON.stringify(shorten(before))}`,
        describe(listing),
      )
      const result = await adapter.read(key, { ifNoneMatch: before, maxBytes })
      expectThat(
        !result.ok && result.kind === 'tooLarge',
        `failure 'tooLarge' for a version that is not the one listed at maxBytes ${maxBytes}`,
        describe(result),
      )
    },
  )

  add('list returns every instance document with the version a read returns', async (adapter) => {
    const names = ['alpha', 'beta', 'gamma']
    const versions = new Map<string, string>()
    for (const name of names) {
      versions.set(keyOf(name), await create(adapter, keyOf(name), encoder.encode(name)))
    }
    const listing = await adapter.list('')
    expectThat(listing.ok, 'a listing', describe(listing))
    if (!listing.ok) return
    const got = new Map(listing.entries.map((entry) => [entry.key, entry.version]))
    expectThat(
      got.size === versions.size &&
        [...versions].every(([key, version]) => got.get(key) === version),
      `exactly ${versions.size} entries, each with the version its write returned`,
      `${listing.entries.length} entries: ${listing.entries.map((entry) => entry.key).join(', ')}`,
    )
    for (const [key] of versions) {
      const read = await adapter.read(key, { maxBytes: MAX })
      expectThat(
        read.ok && read.version === got.get(key),
        `the read version to equal the listed version for ${key}`,
        describe(read),
      )
    }
  })

  add('list of an empty store returns no entries', async (adapter) => {
    const listing = await adapter.list('')
    expectThat(
      listing.ok && listing.entries.length === 0,
      'a listing with no entries',
      describe(listing),
    )
  })

  add('list does not return the probe key', async (adapter) => {
    const kept = keyOf('kept')
    await create(adapter, kept, encoder.encode('kept'))
    const probe = await probeStaleWrite(adapter)
    expectThat(
      probe.ok || probe.problem === 'conditionalWritesDeclaredOff',
      'the probe key to be accepted by the adapter',
      probe.ok ? 'ok' : probe.reason,
    )
    const listing = await adapter.list('')
    expectThat(listing.ok, 'a listing', describe(listing))
    if (!listing.ok) return
    const keys = listing.entries.map((entry) => entry.key)
    expectThat(
      keys.length === 1 && keys[0] === kept,
      `only ${kept} (not ${probeKey()})`,
      `keys ${keys.join(', ')}`,
    )
  })

  add('the stale-write probe passes', async (adapter) => {
    const result = await probeStaleWrite(adapter)
    expectThat(
      result.ok,
      'the stale-write probe to pass',
      result.ok ? 'ok' : `${result.problem}: ${result.reason}`,
    )
  })

  add('the stale-write probe leaves instance documents untouched', async (adapter) => {
    requireConditionalWrites(adapter)
    const key = keyOf('live')
    const bytes = encoder.encode('{"live":true}')
    const version = await create(adapter, key, bytes)
    await probeStaleWrite(adapter)
    await expectFound(adapter, key, bytes, version, 'after the probe')
  })

  return checks
}
