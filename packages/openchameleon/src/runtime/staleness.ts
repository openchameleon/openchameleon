/** Failed refreshes in a row after which the configuration counts as stale. */
export const STALE_AFTER_REFRESHES = 10

/** How often `CONFIG_STALE` repeats while the streak lasts. */
export const STALE_REPEAT_MS = 3_600_000

/**
 * Tracks the streak of refreshes that did not fully succeed and decides which staleness line each
 * one earns. A streak starts at the first refresh that fails or refuses a document and ends at the
 * next that fully succeeds.
 */
export class Staleness {
  #lastSuccess: number
  #count = 0
  #storeFailed = false
  #failedLogged = false
  #lastStaleLine: number | null = null

  constructor(startedAt: number) {
    this.#lastSuccess = startedAt
  }

  /** A refresh fully succeeded. Returns how long the configuration was stale if a store failure ended. */
  success(now: number): { readonly staleMs: number } | null {
    const recovered = this.#storeFailed ? { staleMs: Math.max(0, now - this.#lastSuccess) } : null
    this.#lastSuccess = now
    this.#count = 0
    this.#storeFailed = false
    this.#failedLogged = false
    this.#lastStaleLine = null
    return recovered
  }

  /**
   * A refresh did not fully succeed: the store could not be read (`storeFailure`), or a document
   * was refused. Says whether to log `REFRESH_FAILED` (the first store failure of the streak) and
   * `CONFIG_STALE` (the 10th and then each hour), with the configuration's age.
   */
  failure(
    now: number,
    storeFailure: boolean,
  ): { readonly refreshFailed: boolean; readonly staleAgeMs: number | null } {
    this.#count += 1
    let refreshFailed = false
    if (storeFailure) {
      this.#storeFailed = true
      if (!this.#failedLogged) {
        this.#failedLogged = true
        refreshFailed = true
      }
    }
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
