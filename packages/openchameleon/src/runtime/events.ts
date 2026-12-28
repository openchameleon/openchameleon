import type {
  ChameleonEvent,
  ChameleonEvents,
  ChameleonListener,
  ErrorInfo,
  ReadyInfo,
} from './types.js'

/** Told of a listener that threw or rejected. */
export type ListenerFailure = (
  event: ChameleonEvent,
  error: unknown,
  info: ChameleonEvents[ChameleonEvent],
) => void

type AnyListener = (info: never) => unknown

/**
 * The listeners behind `chameleon.on`. It is not Node's `EventEmitter`, which throws on an `error`
 * event that nobody listens to: here an event without a listener does nothing. Listeners are called
 * in the order they were added, each function once per event, and what one throws or rejects with
 * reaches `failed` and nothing else.
 */
export class Events {
  /** Each listener with a token for that registration, so a removed one is not told later. */
  readonly #listeners: { readonly [E in ChameleonEvent]: Map<AnyListener, object> } = {
    ready: new Map(),
    change: new Map(),
    refresh: new Map(),
    error: new Map(),
  }
  /** The `ready` listeners already told: each hears it once, and is not kept. */
  readonly #told = new WeakSet<AnyListener>()
  readonly #failed: ListenerFailure
  /** Kept for a `ready` listener that arrives late. */
  #ready: ReadyInfo | undefined
  /** `error` events waiting for the caller to have the object; `undefined` when not holding. */
  #held: ErrorInfo[] | undefined
  #closed = false

  constructor(failed: ListenerFailure) {
    this.#failed = failed
  }

  on<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): void {
    const listeners = this.#of(event, listener)
    if (listeners.has(listener) || (event === 'ready' && this.#told.has(listener))) return
    const registration = {}
    listeners.set(listener, registration)
    const ready = this.#ready
    if (event !== 'ready' || ready === undefined) return
    queueMicrotask(() => {
      if (this.#closed || listeners.get(listener) !== registration) return
      this.#call('ready', listener as ChameleonListener<'ready'>, ready)
    })
  }

  off<E extends ChameleonEvent>(event: E, listener: ChameleonListener<E>): void {
    this.#of(event, listener).delete(listener)
    if (event === 'ready') this.#told.delete(listener)
  }

  emit<E extends ChameleonEvent>(event: E, info: ChameleonEvents[E]): void {
    if (this.#closed) return
    if (event === 'ready') this.#ready = info as ReadyInfo
    if (event === 'error' && this.#held !== undefined) {
      this.#held.push(info as ErrorInfo)
      return
    }
    const listeners = this.#listeners[event]
    for (const listener of [...listeners.keys()]) {
      // An earlier listener may have closed the object or removed this one.
      if (this.#closed) return
      if (!listeners.has(listener)) continue
      this.#call(event, listener as ChameleonListener<E>, info)
    }
  }

  /** True while a `ready` listener has not been told. */
  get awaitsReady(): boolean {
    return this.#ready === undefined && this.#listeners.ready.size > 0
  }

  /** Keep `error` events until {@link release}: nobody can be listening yet. */
  hold(): void {
    this.#held = []
  }

  release(): void {
    const held = this.#held ?? []
    this.#held = undefined
    for (const info of held) this.emit('error', info)
  }

  /** No listener is called after this. */
  close(): void {
    this.#closed = true
  }

  #of(event: ChameleonEvent, listener: unknown): Map<AnyListener, object> {
    if (!Object.hasOwn(this.#listeners, event)) {
      throw new TypeError("the event must be 'ready', 'change', 'refresh' or 'error'")
    }
    if (typeof listener !== 'function') throw new TypeError('the listener must be a function')
    return this.#listeners[event]
  }

  #call<E extends ChameleonEvent>(
    event: E,
    listener: ChameleonListener<E>,
    info: ChameleonEvents[E],
  ): void {
    if (event === 'ready') {
      this.#listeners.ready.delete(listener)
      this.#told.add(listener)
    }
    const failed = (error: unknown): void => this.#failed(event, error, info)
    try {
      Promise.resolve(listener(info)).catch(failed)
    } catch (error) {
      failed(error)
    }
  }
}
