import type { Clock } from './clock.js'
import { LOG_LEVELS } from './types.js'
import type { ErrorInfo, Hooks, LogCode, LogFields, Logger, LogLevel } from './types.js'

/** One line a component wants written. */
export interface Line {
  readonly code: LogCode
  readonly instance?: string
  readonly message: string
  /** The level, when this line's differs from the code's usual one. */
  readonly level?: LogLevel
  /** Extra fields beside `code`. Never an id, a payload or a key. */
  readonly fields?: Readonly<Record<string, unknown>>
}

export interface ReporterOptions {
  readonly logger: Logger
  readonly hooks: Hooks
  readonly clock: Clock
}

/** The window of the rate limit: one line per code and instance in each. */
export const RATE_LIMIT_WINDOW_MS = 60_000

const PRUNE_ABOVE = 1024

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

/**
 * The one place a line leaves the library. A line goes to the logger and, for a warning or an
 * error, to `onError`, at the same moment and under one rate limit: one line per code and instance
 * per minute, so a bad id on every request does not flood either. Neither the logger nor a hook
 * can hurt the caller: whatever they throw is caught.
 */
export class Reporter {
  readonly #options: ReporterOptions
  readonly #lastWritten = new Map<string, number>()

  constructor(options: ReporterOptions) {
    this.#options = options
  }

  /** Write a line unless its code and instance already wrote one in the last minute. */
  emit(line: Line): boolean {
    return this.#write(line, true)
  }

  /**
   * Like {@link emit}, for the request path: the rate limit is decided now, so a muted line queues
   * nothing, and a line that is written reaches the logger and `onError` in one microtask after the
   * caller returns, so neither can delay a request. Nothing they throw escapes the microtask.
   */
  emitDeferred(line: Line): boolean {
    if (!this.#admit(line)) return false
    queueMicrotask(() => {
      try {
        this.#deliver(line, true)
      } catch {
        // A line that cannot be delivered must not become an uncaught exception.
      }
    })
    return true
  }

  /**
   * Call a hook now, catching a throw and a rejection and logging `HOOK_FAILED` for it. `forCode`
   * is the code of the line an `onError` call was made for.
   */
  callHook(
    name: 'onStart' | 'onRefresh' | 'onError',
    call: () => unknown,
    forCode?: LogCode,
  ): void {
    const failed = (error: unknown): void => {
      this.#write(
        {
          code: 'HOOK_FAILED',
          message: `the ${name} hook threw or rejected`,
          fields: {
            hook: name,
            errorName: errorName(error),
            ...(forCode === undefined ? {} : { forCode }),
          },
        },
        false,
      )
    }
    try {
      Promise.resolve(call()).catch(failed)
    } catch (error) {
      failed(error)
    }
  }

  #write(line: Line, callOnError: boolean): boolean {
    if (!this.#admit(line)) return false
    this.#deliver(line, callOnError)
    return true
  }

  /** The rate limit: true, and the time noted, when the line may be written now. */
  #admit(line: Line): boolean {
    const { clock } = this.#options
    const now = clock.now()
    const key = `${line.code}\u0000${line.instance ?? ''}`
    const last = this.#lastWritten.get(key)
    // A clock that stepped backwards (negative age) counts as expired, never as muted.
    if (last !== undefined && now >= last && now - last < RATE_LIMIT_WINDOW_MS) return false
    this.#lastWritten.set(key, now)
    if (this.#lastWritten.size > PRUNE_ABOVE) {
      for (const [other, at] of this.#lastWritten) {
        if (now < at || now - at >= RATE_LIMIT_WINDOW_MS) this.#lastWritten.delete(other)
      }
    }
    return true
  }

  /** The logger call and, for a warning or an error, the `onError` call. */
  #deliver(line: Line, callOnError: boolean): void {
    const { logger, hooks } = this.#options
    const level = line.level ?? LOG_LEVELS[line.code]
    const fields: LogFields = {
      code: line.code,
      ...(line.instance === undefined ? {} : { instance: line.instance }),
      ...line.fields,
    }
    try {
      logger[level](line.message, fields)
    } catch {
      // A logger that throws must not reach a request or a refresh.
    }
    if (callOnError && level !== 'info' && hooks.onError !== undefined) {
      const onError = hooks.onError
      const info: ErrorInfo = {
        code: line.code,
        level,
        ...(line.instance === undefined ? {} : { instance: line.instance }),
        message: line.message,
      }
      this.callHook('onError', () => onError(info), line.code)
    }
  }
}
