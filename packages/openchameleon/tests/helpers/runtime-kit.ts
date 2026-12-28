import { serializeDocument } from '@/core/document.js'
import type { StoredArm, StoredDocument } from '@/core/document.js'
import {
  activateExperiment,
  archiveExperiment,
  createExperiment,
  EMPTY_DOCUMENT,
} from '@/core/lifecycle.js'
import { Runtime } from '@/runtime/runtime.js'
import type { Clock } from '@/runtime/clock.js'
import type {
  Chameleon,
  CreateOptions,
  ErrorInfo,
  LogFields,
  RefreshInfo,
  StartInfo,
} from '@/runtime/types.js'
import {
  instanceKey,
  type IStorageAdapter,
  type StorageFailureKind,
} from '@/storage/adapter-kit.js'
import { memoryAdapter, type MemoryAdapterFlaws } from './memory-adapter.js'

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** A clock whose time moves only when a test says so, and that counts its pending timers. */
export class FakeClock implements Clock {
  #now: number
  #next = 1
  readonly #timers = new Map<number, { at: number; callback: () => void }>()

  /** Far from any real date, so code that reads the real clock instead of this one shows. */
  constructor(start = Date.UTC(2001, 1, 3, 4, 5, 6)) {
    this.#now = start
  }

  now(): number {
    return this.#now
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.#next++
    this.#timers.set(id, { at: this.#now + delayMs, callback })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.#timers.delete(handle as number)
  }

  /** How many timers are waiting. */
  get pending(): number {
    return this.#timers.size
  }

  /** The delay of the one pending timer, from now. */
  get nextDelay(): number {
    const [only] = [...this.#timers.values()]
    return (only as { at: number }).at - this.#now
  }

  /** Move time forward, running each due timer in order and letting its work finish. */
  async advance(ms: number): Promise<void> {
    const target = this.#now + ms
    for (;;) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort(([, a], [, b]) => a.at - b.at)[0]
      if (due === undefined) break
      this.#timers.delete(due[0])
      this.#now = Math.max(this.#now, due[1].at)
      due[1].callback()
      await settle()
    }
    this.#now = target
    await settle()
  }
}

export type Fault = StorageFailureKind | 'throw'

/** A memory adapter a test can make fail, and whose calls it can count. */
export interface ControlledAdapter extends IStorageAdapter {
  /** What `list` does: answer normally (`undefined`), fail with a kind, or throw. */
  listFault: Fault | undefined
  /** What `read` does for every key, or for one name. */
  readFault: Fault | undefined
  readFaultFor: { name: string; fault: Fault } | undefined
  readonly calls: { list: number; reads: string[] }
  put(name: string, document: StoredDocument | Uint8Array): Promise<void>
  remove(name: string): void
}

export function controlledAdapter(flaws: MemoryAdapterFlaws = {}): ControlledAdapter {
  const inner = memoryAdapter(flaws)
  const removed = new Set<string>()
  const state = {
    listFault: undefined as Fault | undefined,
    readFault: undefined as Fault | undefined,
    readFaultFor: undefined as { name: string; fault: Fault } | undefined,
    calls: { list: 0, reads: [] as string[] },
  }
  const adapter: ControlledAdapter = {
    capabilities: inner.capabilities,
    get listFault() {
      return state.listFault
    },
    set listFault(value) {
      state.listFault = value
    },
    get readFault() {
      return state.readFault
    },
    set readFault(value) {
      state.readFault = value
    },
    get readFaultFor() {
      return state.readFaultFor
    },
    set readFaultFor(value) {
      state.readFaultFor = value
    },
    calls: state.calls,
    async list(prefix) {
      state.calls.list += 1
      if (state.listFault === 'throw') throw new Error('boom')
      if (state.listFault !== undefined) {
        return { ok: false, kind: state.listFault as 'unreachable' } as never
      }
      const listed = await inner.list(prefix)
      if (!listed.ok) return listed
      return { ok: true, entries: listed.entries.filter(({ key }) => !removed.has(key)) }
    },
    async read(key, options) {
      state.calls.reads.push(key)
      const fault =
        state.readFaultFor !== undefined && key === instanceKey(state.readFaultFor.name)
          ? state.readFaultFor.fault
          : state.readFault
      if (fault === 'throw') throw new Error('boom')
      if (fault !== undefined) return { ok: false, kind: fault } as never
      if (removed.has(key)) return { ok: false, kind: 'notFound' }
      return inner.read(key, options)
    },
    write: (key, bytes, ifMatch) => inner.write(key, bytes, ifMatch),
    async put(name, document) {
      const key = instanceKey(name) as string
      removed.delete(key)
      const bytes = document instanceof Uint8Array ? document : serializeDocument(document)
      const current = await inner.read(key, { maxBytes: Number.MAX_SAFE_INTEGER })
      const result = await inner.write(
        key,
        bytes,
        current.ok && current.status === 'found' ? current.version : undefined,
      )
      if (!result.ok) throw new Error('test setup write failed')
    },
    remove(name) {
      removed.add(instanceKey(name) as string)
    },
  }
  return adapter
}

/** What a user is told to do with a document an earlier release wrote. It must never say to delete. */
export const OLD_FORMAT_ADVICE =
  "is older than this library reads: move the document out of the store's folder, keep it, and create its experiments again under new names (or import them again from aws-chameleon)"

const SEED = 2903771455
let tick = 0
const meta = (): { at: string } => ({
  at: new Date(Date.UTC(2026, 0, 1) + ++tick * 1000).toISOString(),
})

export const arm = (name: string, data: unknown, locales?: Record<string, unknown>): StoredArm =>
  ({ name, data, ...(locales === undefined ? {} : { locales }) }) as StoredArm

export interface DocSpec {
  readonly name?: string
  readonly state?: 'draft' | 'live' | 'archived'
  readonly control?: StoredArm
  readonly variations?: readonly StoredArm[]
}

/** A document with one experiment in the given state. */
export function doc(spec: DocSpec = {}): StoredDocument {
  const name = spec.name ?? 'paywall-2026'
  let document = createExperiment(
    EMPTY_DOCUMENT,
    {
      name,
      seed: SEED,
      control: spec.control ?? arm('control', { layout: 'classic', trialDays: 7 }),
      variations: spec.variations ?? [arm('slideshow', { layout: 'slideshow', trialDays: 7 })],
      splits: [50, 50],
    },
    meta(),
  )
  if (spec.state === 'live') document = activateExperiment(document, name, meta())
  if (spec.state === 'archived') document = archiveExperiment(document, name, meta())
  return document
}

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)

/**
 * The stored bytes of a document whose locales multiply into `2 * keys * locales` payload values:
 * two arms of `keys` values each, translated into `locales` languages. Bytes, because a document
 * over the default limit is one `doc` and the adapter's `put` of a document would refuse.
 */
export function translatedBytes(
  keys: number,
  locales: number,
  state: NonNullable<DocSpec['state']> = 'draft',
): Uint8Array {
  const data = Object.fromEntries(Array.from({ length: keys }, (_, i) => [`k${i}`, 1]))
  const tags = Object.fromEntries(
    Array.from({ length: locales }, (_, i) => [`en-x-${i}`, { k0: 2 }]),
  )
  const small = arm('control', { k0: 1 })
  const raw = JSON.parse(
    JSON.stringify(doc({ state, control: small, variations: [arm('slideshow', { k0: 1 })] })),
  ) as { experiments: { control: object; variations: object[] }[] }
  const experiment = raw.experiments[0] as (typeof raw.experiments)[number]
  Object.assign(experiment.control, { data, locales: tags })
  Object.assign(experiment.variations[0] as object, { data, locales: tags })
  return bytesOf(JSON.stringify(raw))
}

export interface Recorded {
  readonly logs: { level: 'info' | 'warn' | 'error'; message: string; fields: LogFields }[]
  readonly errors: ErrorInfo[]
  readonly refreshes: RefreshInfo[]
  readonly starts: StartInfo[]
}

export interface Harness extends Recorded {
  readonly adapter: ControlledAdapter
  readonly clock: FakeClock
  /** Lines logged with one code. */
  lines(code: string): Recorded['logs']
  chameleon: Chameleon
  runtime: Runtime
}

/** Start a runtime on a controlled adapter, a fake clock and recording hooks. */
export async function startHarness(
  setup: (adapter: ControlledAdapter) => Promise<void> = async () => undefined,
  options: { [K in keyof CreateOptions]?: CreateOptions[K] | undefined } = {},
  flaws: MemoryAdapterFlaws = {},
  random: () => number = () => 0.5,
  /** Runs while `create` is waiting, so a test can move the clock past a bound. */
  whileStarting?: (clock: FakeClock) => Promise<void>,
): Promise<Harness> {
  const adapter = controlledAdapter(flaws)
  await setup(adapter)
  const clock = new FakeClock()
  const recorded: Recorded = { logs: [], errors: [], refreshes: [], starts: [] }
  const log =
    (level: 'info' | 'warn' | 'error') =>
    (message: string, fields: LogFields): void => {
      recorded.logs.push({ level, message, fields })
    }
  const starting = Runtime.start(
    {
      storage: adapter,
      onExposure: () => undefined,
      logger: { info: log('info'), warn: log('warn'), error: log('error') },
      onStart: (info) => recorded.starts.push(info),
      onRefresh: (info) => recorded.refreshes.push(info),
      onError: (info) => recorded.errors.push(info),
      ...options,
    } as CreateOptions,
    { clock, random },
  )
  await whileStarting?.(clock)
  const runtime = await starting
  return {
    ...recorded,
    adapter,
    clock,
    chameleon: runtime,
    runtime,
    lines: (code) => recorded.logs.filter((line) => line.fields.code === code),
  }
}
