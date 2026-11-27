/** An opaque handle for a pending timer. */
export type TimerHandle = unknown

/** The time the runtime sees, injected so tests can drive it. */
export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number
  /** Run `callback` once after `delayMs`. */
  setTimeout(callback: () => void, delayMs: number): TimerHandle
  clearTimeout(handle: TimerHandle): void
}

/** A random source: a number in `[0, 1)`. */
export type Random = () => number

/**
 * The real clock. Its timers never hold the process open: a program with nothing else to do exits
 * even while a refresh is pending.
 */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    timer.unref()
    return timer
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout)
  },
}
