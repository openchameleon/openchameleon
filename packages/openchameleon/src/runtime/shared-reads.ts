/**
 * Reads of the same thing, shared by the callers that wait at the same time. A caller never gets a
 * read that began before it asked, unless it says that the result will do: such a read may have
 * missed a change that has landed since.
 *
 *   call A ──► read 1 ─────────► A
 *   call B       waits ────────► B, when read 1 brought what it asked for
 *   call C       waits ────────► read 2 ─────► C      one read 2 for everybody left waiting
 *   call D            waits ───► read 2 ─────► D
 */
export class SharedReads<R> {
  readonly #read: (key: string) => Promise<R>
  readonly #running = new Map<string, Promise<R>>()

  constructor(read: (key: string) => Promise<R>) {
    this.#read = read
  }

  /** The result of a read of `key`; `accepts` says whether that of a read already running will do. */
  async get(key: string, accepts: (result: R) => boolean): Promise<R> {
    const running = this.#running.get(key)
    if (running === undefined) return this.#start(key)
    try {
      const result = await running
      if (accepts(result)) return result
    } catch {
      // It failed for whoever started it. This caller gets a read of its own time.
    }
    // The first to wake starts it; the others find it running, and it began after they all asked.
    return this.#running.get(key) ?? this.#start(key)
  }

  #start(key: string): Promise<R> {
    const run = async (): Promise<R> => {
      try {
        return await this.#read(key)
      } finally {
        this.#running.delete(key)
      }
    }
    const running = run()
    this.#running.set(key, running)
    return running
  }
}
