/** An opaque handle for a pending timer. */
export type TimerHandle = unknown

/** The time the runtime sees, injected so tests can drive it. */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number
  /**
   * Run `callback` once after `delayMs`. With `hold`, the pending timer keeps the process running;
   * without it, it never does.
   */
  setTimeout(
    callback: () => void,
    delayMs: number,
    options?: { readonly hold?: boolean },
  ): TimerHandle
  clearTimeout(handle: TimerHandle): void
}

/** A random source: a number in `[0, 1)`. */
export type Random = () => number

/**
 * The real clock. A timer holds the process open only when asked to: a program with nothing else to
 * do exits even while a refresh is pending.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(callback, delayMs, options) {
    const timer = setTimeout(callback, delayMs)
    if (options?.hold !== true) timer.unref()
    return timer
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout)
  },
}
