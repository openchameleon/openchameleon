/** Failed refreshes in a row after which the configuration counts as stale. */
export const STALE_AFTER_REFRESHES = 10

/**
 * Why a refresh did not fully succeed: the store could not be read, it listed no document although
 * some are held, or a document was refused.
 */
export type Setback = 'unreadable' | 'empty' | 'refused'

/** How often `CONFIG_STALE` repeats while the streak lasts. */
export const STALE_REPEAT_MS = 3_600_000

/**
 * Tracks the streak of refreshes that did not fully succeed and decides which staleness line each
 * one earns. A streak starts at the first refresh that fails or refuses a document and ends at the
 * next that fully succeeds.
 */
export class Staleness {
  /** When the last fully successful refresh started; the start of tracking until one has. */
  #lastSuccess: number
  #succeeded = false
  #count = 0
  #storeFailed = false
  #failedLogged = false
  #lastStaleLine: number | null = null

  constructor(startedAt: number) {
    this.#lastSuccess = startedAt
  }

  /** When the last refresh that fully succeeded started, or `null` when none has. */
  get lastSuccess(): number | null {
    return this.#succeeded ? this.#lastSuccess : null
  }

  /**
   * A refresh fully succeeded. Returns how long the configuration was stale if a store failure ended.
   * Ages are measured from `startedAt`, when that refresh started: what it read is at least that new.
   */
  success(now: number, startedAt = now): { readonly staleMs: number } | null {
    const recovered = this.#storeFailed ? { staleMs: Math.max(0, now - this.#lastSuccess) } : null
    this.#lastSuccess = startedAt
    this.#succeeded = true
    this.#count = 0
    this.#storeFailed = false
    this.#failedLogged = false
    this.#lastStaleLine = null
    return recovered
  }

  /**
   * A refresh did not fully succeed. Says whether to log `REFRESH_FAILED` (the first time in the
   * streak that the store could not be read) and `CONFIG_STALE` (the 10th and then each hour), with
   * the configuration's age. An unreadable or emptied store is what `success` reports a recovery from.
   */
  failure(
    now: number,
    setback: Setback,
  ): { readonly refreshFailed: boolean; readonly staleAgeMs: number | null } {
    this.#count += 1
    if (setback !== 'refused') this.#storeFailed = true
    const refreshFailed = setback === 'unreadable' && !this.#failedLogged
    if (refreshFailed) this.#failedLogged = true
    let staleAgeMs: number | null = null
    if (
      this.#count >= STALE_AFTER_REFRESHES &&
      (this.#lastStaleLine === null ||
        now < this.#lastStaleLine ||
        now - this.#lastStaleLine >= STALE_REPEAT_MS)
    ) {
      this.#lastStaleLine = now
      staleAgeMs = Math.max(0, now - this.#lastSuccess)
    }
    return { refreshFailed, staleAgeMs }
  }
}
