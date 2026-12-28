import { describe, expect, it } from 'vitest'
import { StartupError } from '@/core/errors.js'
import { STALE_AFTER_REFRESHES } from '@/runtime/staleness.js'
import type { CreateOptions, ExposureEvent } from '@/runtime/types.js'
import { bytesOf, doc, startHarness } from '../helpers/runtime-kit.js'
import type { ControlledAdapter, Harness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const DEFAULT = { layout: 'classic', trialDays: 7 }
const NAMES = ['alpha', 'beta'] as const
const BROKEN = bytesOf('{not json')

type Condition = 'empty listing' | 'failed listing' | 'one missing' | 'one refused' | 'one unread'
type Mode = 'fail-fast' | 'serve-defaults'

/** What the row expects: the log codes with their levels and instances, and what is served. */
interface Expected {
  readonly rejects?: string
  readonly logs: readonly string[]
  /** The instances that serve an arm; the others serve their defaults. */
  readonly serving: readonly string[]
  /** The instances `onStart` named (startup rows), `null` when it was not called. */
  readonly started?: readonly string[] | null
}

const bothDefaultNotFound = ['info INSTANCE_NOT_FOUND alpha', 'info INSTANCE_NOT_FOUND beta']

/** Startup: what `create` meets, under each mode. */
const STARTUP: Record<Condition, Record<Mode, Expected>> = {
  'empty listing': {
    'fail-fast': { logs: ['warn STORE_EMPTY', ...bothDefaultNotFound], serving: [], started: [] },
    'serve-defaults': {
      logs: ['warn STORE_EMPTY', ...bothDefaultNotFound],
      serving: [],
      started: [],
    },
  },
  'failed listing': {
    'fail-fast': { rejects: 'STORE_UNREACHABLE', logs: [], serving: [] },
    'serve-defaults': { logs: ['warn REFRESH_FAILED'], serving: [], started: null },
  },
  'one missing': {
    'fail-fast': {
      logs: ['info INSTANCE_NOT_FOUND beta'],
      serving: ['alpha'],
      started: ['alpha'],
    },
    'serve-defaults': {
      logs: ['info INSTANCE_NOT_FOUND beta'],
      serving: ['alpha'],
      started: ['alpha'],
    },
  },
  'one refused': {
    'fail-fast': { rejects: 'INVALID_DOCUMENT', logs: [], serving: [] },
    'serve-defaults': {
      logs: ['error DOCUMENT_REFUSED beta'],
      serving: ['alpha'],
      started: ['alpha'],
    },
  },
  'one unread': {
    'fail-fast': { rejects: 'STORE_UNREACHABLE', logs: [], serving: [] },
    'serve-defaults': { logs: ['warn REFRESH_FAILED'], serving: ['alpha'], started: ['alpha'] },
  },
}

/** A refresh of a running process that holds both: the same under either mode. */
interface Refresh {
  readonly logs: readonly string[]
  readonly serving: readonly string[]
  /** Whether `onRefresh` was called. */
  readonly refreshed: boolean
  /** The tenth such pass in a row logs `CONFIG_STALE`, naming these (`[]`: the whole store). */
  readonly stale: readonly string[] | null
}

const REFRESH: Record<Condition, Refresh> = {
  'empty listing': {
    logs: ['error STORE_EMPTY'],
    serving: ['alpha', 'beta'],
    refreshed: false,
    stale: [],
  },
  'failed listing': {
    logs: ['warn REFRESH_FAILED'],
    serving: ['alpha', 'beta'],
    refreshed: false,
    stale: [],
  },
  'one missing': {
    logs: ['warn INSTANCE_REMOVED beta'],
    serving: ['alpha'],
    refreshed: true,
    stale: null,
  },
  'one refused': {
    logs: ['error DOCUMENT_REFUSED beta'],
    serving: ['alpha', 'beta'],
    refreshed: true,
    stale: ['beta'],
  },
  'one unread': {
    logs: ['warn REFRESH_FAILED'],
    serving: ['alpha', 'beta'],
    refreshed: false,
    stale: ['beta'],
  },
}

async function putBoth(a: ControlledAdapter): Promise<void> {
  for (const name of NAMES) await a.put(name, doc({ state: 'live' }))
}

const lines = (h: Harness, from = 0): string[] =>
  h.logs.slice(from).map((l) => {
    const instance = l.fields.instance === undefined ? '' : ` ${String(l.fields.instance)}`
    return `${l.level} ${l.fields.code}${instance}`
  })

/** The instances that assign an arm, having checked that only they record an exposure. */
function serving(h: Harness, exposures: ExposureEvent[]): string[] {
  const from = exposures.length
  const names = NAMES.filter(
    (name) => h.chameleon.getInstance(name, { default: DEFAULT }).getVariation('u1').variation,
  )
  expect(exposures.slice(from).map((e) => e.instance)).toEqual(names)
  return names
}

async function start(
  setup: (a: ControlledAdapter) => Promise<void>,
  startup: Mode,
): Promise<{ h: Harness; exposures: ExposureEvent[] }> {
  const exposures: ExposureEvent[] = []
  const h = await startHarness(setup, {
    startup,
    onExposure: (event: ExposureEvent) => void exposures.push(event),
  } satisfies Partial<CreateOptions>)
  return { h, exposures }
}

const ARRANGE: Record<Condition, (a: ControlledAdapter) => Promise<void>> = {
  'empty listing': async () => undefined,
  'failed listing': async (a) => {
    await putBoth(a)
    a.listFault = 'unreachable'
  },
  'one missing': async (a) => a.put('alpha', doc({ state: 'live' })),
  'one refused': async (a) => {
    await a.put('alpha', doc({ state: 'live' }))
    await a.put('beta', BROKEN)
  },
  'one unread': async (a) => {
    await putBoth(a)
    a.readFaultFor = { name: 'beta', fault: 'unreachable' }
  },
}

const DISTURB: Record<Condition, (a: ControlledAdapter) => Promise<void>> = {
  'empty listing': async (a) => {
    for (const name of NAMES) a.remove(name)
  },
  'failed listing': async (a) => void (a.listFault = 'unreachable'),
  'one missing': async (a) => a.remove('beta'),
  'one refused': async (a) => a.put('beta', BROKEN),
  'one unread': async (a) => {
    await a.put('beta', doc({ state: 'live', name: 'next' }))
    a.readFaultFor = { name: 'beta', fault: 'unreachable' }
  },
}

const CONDITIONS = Object.keys(STARTUP) as Condition[]
const MODES: readonly Mode[] = ['fail-fast', 'serve-defaults']
const ROWS = CONDITIONS.flatMap((condition) => MODES.map((mode) => ({ condition, mode })))

describe('startup, by what the store answers and the startup option', () => {
  it.each(ROWS)('$condition, $mode', async ({ condition, mode }) => {
    const expected = STARTUP[condition][mode]
    if (expected.rejects !== undefined) {
      const error = await start(ARRANGE[condition], mode).then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(StartupError)
      expect((error as StartupError).code).toBe(expected.rejects)
      if (expected.rejects === 'INVALID_DOCUMENT') {
        expect((error as StartupError).message).toContain("'beta'")
      }
      return
    }
    const { h, exposures } = await start(ARRANGE[condition], mode)
    expect(serving(h, exposures)).toEqual(expected.serving)
    await h.clock.advance(0)
    expect(lines(h)).toEqual(expected.logs)
    expect(h.starts.map((s) => s.instances.map((i) => i.name))).toEqual(
      expected.started === null ? [] : [expected.started],
    )
    await h.chameleon.close()
  })
})

describe('a refresh of a running process, by what the store answers and the startup option', () => {
  it.each(ROWS)('$condition, $mode', async ({ condition, mode }) => {
    const expected = REFRESH[condition]
    const { h, exposures } = await start(putBoth, mode)
    serving(h, exposures)
    await DISTURB[condition](h.adapter)
    await h.clock.advance(INTERVAL)
    expect(lines(h)).toEqual(expected.logs)
    expect(serving(h, exposures)).toEqual(expected.serving)
    expect(h.refreshes).toHaveLength(expected.refreshed ? 1 : 0)
    for (let pass = 1; pass < STALE_AFTER_REFRESHES; pass++) await h.clock.advance(INTERVAL)
    const stale = h.lines('CONFIG_STALE')
    expect(stale).toHaveLength(expected.stale === null ? 0 : 1)
    if (expected.stale !== null) {
      expect(stale[0]?.fields.instances).toEqual(
        expected.stale.length === 0 ? undefined : expected.stale,
      )
      for (const name of expected.stale) expect(stale[0]?.message).toContain(name)
    }
    await h.chameleon.close()
  })
})

describe('an emptied store', () => {
  it('is named without any location, and the usual recovery line follows when documents return', async () => {
    const { h } = await start(putBoth, 'fail-fast')
    for (const name of NAMES) h.adapter.remove(name)
    for (let pass = 0; pass < 3; pass++) await h.clock.advance(INTERVAL)
    expect(lines(h)).toEqual(Array.from({ length: 2 }, () => 'error STORE_EMPTY'))
    expect(h.errors.map((e) => e.code)).toEqual(['STORE_EMPTY', 'STORE_EMPTY'])
    await putBoth(h.adapter)
    await h.clock.advance(INTERVAL)
    expect(h.lines('CONFIG_RECOVERED')).toHaveLength(1)
    await h.chameleon.close()
  })

  it('that holds only the one held instance keeps its copy: removing it is not an INSTANCE_REMOVED', async () => {
    const { h, exposures } = await start(
      async (a) => a.put('alpha', doc({ state: 'live' })),
      'fail-fast',
    )
    h.adapter.remove('alpha')
    await h.clock.advance(INTERVAL)
    expect(serving(h, exposures)).toEqual(['alpha'])
    expect(h.lines('INSTANCE_REMOVED')).toEqual([])
    await h.chameleon.close()
  })

  it('a process that never held a document logs nothing on its refreshes', async () => {
    const { h } = await start(async () => undefined, 'fail-fast')
    const before = h.logs.length
    for (let pass = 0; pass < 12; pass++) await h.clock.advance(INTERVAL)
    expect(h.logs.slice(before)).toEqual([])
    expect(h.refreshes).toHaveLength(12)
    await h.chameleon.close()
  })

  it('a store that could not be listed at startup and then lists nothing warns STORE_EMPTY and names unfound instances', async () => {
    const { h } = await start(async (a) => void (a.listFault = 'unreachable'), 'serve-defaults')
    h.chameleon.getInstance('alpha', { default: DEFAULT })
    expect(h.lines('INSTANCE_NOT_FOUND')).toEqual([])
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL)
    expect(lines(h).slice(1)).toEqual([
      'warn STORE_EMPTY',
      'info INSTANCE_NOT_FOUND alpha',
      'info CONFIG_RECOVERED',
    ])
    await h.chameleon.close()
  })

  it('logs INSTANCE_NOT_FOUND once per name, however often getInstance is called', async () => {
    const { h } = await start(putBoth, 'fail-fast')
    for (let i = 0; i < 3; i++) h.chameleon.getInstance('paywal', { default: DEFAULT })
    await h.clock.advance(120_000)
    h.chameleon.getInstance('paywal', { default: DEFAULT })
    expect(h.lines('INSTANCE_NOT_FOUND')).toHaveLength(1)
    await h.chameleon.close()
  })
})

describe('serve-defaults serves what it can', () => {
  it('retries the unread document at each refresh and serves it once it is read', async () => {
    const { h, exposures } = await start(ARRANGE['one unread'], 'serve-defaults')
    await h.clock.advance(INTERVAL)
    expect(serving(h, exposures)).toEqual(['alpha'])
    h.adapter.readFaultFor = undefined
    await h.clock.advance(INTERVAL)
    expect(serving(h, exposures)).toEqual(['alpha', 'beta'])
    expect(h.refreshes).toEqual([{ changed: ['beta'], removed: [] }])
    expect(h.starts).toHaveLength(1)
    await h.chameleon.close()
  })

  it('serves what loaded when the first pass reaches its 5 second bound', async () => {
    const exposures: ExposureEvent[] = []
    const h = await startHarness(
      async (a) => {
        await putBoth(a)
        const read = a.read.bind(a)
        a.read = (key, options) =>
          key === 'beta.json' ? new Promise(() => undefined) : read(key, options)
      },
      {
        startup: 'serve-defaults',
        onExposure: (event: ExposureEvent) => void exposures.push(event),
      },
      {},
      () => 0.5,
      async (clock) => {
        await clock.advance(0) // the listing and the first read answer
        await clock.advance(5_000)
      },
    )
    expect(serving(h, exposures)).toEqual(['alpha'])
    expect(lines(h)).toEqual(['warn REFRESH_FAILED'])
    expect(h.starts.map((s) => s.instances.map((i) => i.name))).toEqual([['alpha']])
    await h.chameleon.close()
  })

  it('CONFIG_STALE speaks of the whole store when no instance is current', async () => {
    const { h } = await start(async (a) => a.put('alpha', BROKEN), 'serve-defaults')
    for (let pass = 1; pass < STALE_AFTER_REFRESHES; pass++) await h.clock.advance(INTERVAL)
    expect(h.lines('CONFIG_STALE')[0]?.fields.instances).toBeUndefined()
    // This server holds no copy of anything, so the line must not promise one.
    expect(h.lines('CONFIG_STALE')[0]?.message).toMatch(/, or the default where there is none$/)
    await h.chameleon.close()
  })
})

describe('one read that never answers', () => {
  const DEADLINE = 3 * INTERVAL

  /** Holds alpha and beta, then changes both and makes beta's read wait for `release`. */
  async function hungBeta(): Promise<{
    h: Harness
    exposures: ExposureEvent[]
    release: () => Promise<void>
  }> {
    const { h, exposures } = await start(putBoth, 'fail-fast')
    for (const name of NAMES) h.chameleon.getInstance(name, { default: DEFAULT })
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (open = resolve))
    const read = h.adapter.read.bind(h.adapter)
    h.adapter.read = async (key, options) => {
      if (key === 'beta.json') await gate
      return read(key, options)
    }
    for (const name of NAMES) await h.adapter.put(name, doc({ state: 'live', name: 'next' }))
    await h.clock.advance(INTERVAL)
    const release = async (): Promise<void> => {
      open()
      await h.clock.advance(0)
      await h.clock.advance(0)
    }
    return { h, exposures, release }
  }

  const experimentOf = (h: Harness, name: string): string | undefined =>
    h.chameleon.getInstance(name, { default: DEFAULT }).getVariation('u1').experiment ?? undefined

  it('at the deadline applies what was read, keeps the last copy of the rest and names it', async () => {
    const { h } = await hungBeta()
    await h.clock.advance(DEADLINE)
    expect(experimentOf(h, 'alpha')).toBe('next')
    expect(experimentOf(h, 'beta')).toBe('paywall-2026')
    expect(lines(h)).toEqual(['warn REFRESH_FAILED'])
    expect(h.refreshes).toEqual([])
    for (let i = 0; i < 20 && h.lines('CONFIG_STALE').length === 0; i++) {
      await h.clock.advance(INTERVAL + DEADLINE)
    }
    expect(h.lines('CONFIG_STALE')[0]?.fields.instances).toEqual(['beta'])
    await h.chameleon.close()
  })

  it('still drops an instance the listing no longer shows', async () => {
    const { h } = await hungBeta()
    await h.chameleon.close()
    const second = await start(async (a) => {
      await putBoth(a)
      await a.put('gamma', doc({ state: 'live' }))
    }, 'fail-fast')
    second.h.adapter.read = () => new Promise(() => undefined)
    await second.h.adapter.put('beta', doc({ state: 'live', name: 'next' }))
    second.h.adapter.remove('gamma')
    await second.h.clock.advance(INTERVAL)
    await second.h.clock.advance(DEADLINE)
    expect(second.h.lines('INSTANCE_REMOVED').map((l) => l.fields.instance)).toEqual(['gamma'])
    await second.h.chameleon.close()
  })

  it('changes nothing when it answers after the deadline', async () => {
    const { h, release } = await hungBeta()
    await h.clock.advance(DEADLINE)
    const view = h.runtime.getInstance('beta', { default: DEFAULT }).view()
    const before = lines(h)
    await release()
    expect(h.runtime.getInstance('beta', { default: DEFAULT }).view()).toBe(view)
    expect(lines(h)).toEqual(before)
    await h.chameleon.close()
  })
})

/** Make the listing report `keys` as names that are not regular files. */
function skip(a: ControlledAdapter, keys: readonly string[]): void {
  const list = a.list.bind(a)
  a.list = async (prefix) => {
    const listed = await list(prefix)
    return listed.ok ? { ...listed, skipped: keys } : listed
  }
}

describe('a listing with no document but a skipped name', () => {
  it('keeps every copy when the skipped name is not one that is held', async () => {
    const { h, exposures } = await start(putBoth, 'fail-fast')
    for (const name of NAMES) h.adapter.remove(name)
    skip(h.adapter, ['zzz.json'])
    await h.clock.advance(INTERVAL)
    expect(serving(h, exposures)).toEqual(['alpha', 'beta'])
    expect(lines(h)).toEqual(['error STORE_EMPTY'])
    await h.chameleon.close()
  })

  it('drops the copy of a held name that is itself skipped', async () => {
    const { h, exposures } = await start(
      async (a) => a.put('alpha', doc({ state: 'live' })),
      'fail-fast',
    )
    h.adapter.remove('alpha')
    skip(h.adapter, ['alpha.json'])
    await h.clock.advance(INTERVAL)
    expect(serving(h, exposures)).toEqual([])
    await h.chameleon.close()
  })

  it('a skipped name is refused, never logged as INSTANCE_REMOVED', async () => {
    const { h } = await start(putBoth, 'fail-fast')
    h.adapter.remove('beta')
    skip(h.adapter, ['beta.json'])
    await h.clock.advance(INTERVAL)
    expect(lines(h)).toEqual(['error DOCUMENT_REFUSED beta'])
    await h.chameleon.close()
  })
})
