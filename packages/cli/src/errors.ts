import {
  ChameleonError,
  ConflictError,
  NotFoundError,
  StartupError,
  StorageError,
  ValidationError,
} from 'openchameleon'

/** The exit code of every outcome, as the command-line documentation lists them. */
export const EXIT = {
  ok: 0,
  refused: 1,
  conflict: 2,
  notFound: 3,
  storeUnusable: 4,
  usage: 64,
} as const

/** The command was used wrongly: an unknown command or flag, a missing argument, a bad config file. */
export class UsageError extends Error {
  override readonly name: string = 'UsageError'
}

/** The input was understood but refused: a file that is not valid JSON or does not have the right shape. */
export class RefusedError extends Error {
  override readonly name: string = 'RefusedError'
  readonly code = 'INVALID_FILE'
}

/**
 * A change that needs a yes was not given one: there was no terminal to ask, `--json` never asks, or
 * the person answered no. Nothing was written. `change` is the diff that would have been applied, so a
 * script that gets this in `--json` can show it.
 */
export class ConfirmationError extends Error {
  override readonly name: string = 'ConfirmationError'
  constructor(
    readonly code: 'CONFIRMATION_REQUIRED' | 'DECLINED',
    message: string,
    readonly change?: unknown,
  ) {
    super(message)
  }
}

/** A failure as the CLI reports it: a stable code, a message safe to print, and the exit code. */
export interface Failure {
  readonly code: string
  readonly message: string
  readonly exitCode: number
  /** The diff a refused confirmation would have applied; printed in `--json` errors only. */
  readonly change?: unknown
}

/**
 * Map any thrown value to the failure the CLI reports. This is the one place that turns an error
 * class into an exit code, so every command shares it.
 */
export function failureOf(error: unknown): Failure {
  if (error instanceof UsageError) {
    return { code: 'USAGE', message: error.message, exitCode: EXIT.usage }
  }
  if (error instanceof RefusedError) {
    return { code: error.code, message: error.message, exitCode: EXIT.refused }
  }
  if (error instanceof ConfirmationError) {
    return {
      code: error.code,
      message: error.message,
      exitCode: EXIT.refused,
      ...(error.change === undefined ? {} : { change: error.change }),
    }
  }
  if (error instanceof ChameleonError) {
    return { code: error.code, message: error.message, exitCode: exitCodeOfChameleonError(error) }
  }
  const detail = error instanceof Error ? error.message : String(error)
  return { code: 'UNEXPECTED', message: `unexpected error: ${detail}`, exitCode: EXIT.refused }
}

function exitCodeOfChameleonError(error: ChameleonError): number {
  if (error instanceof ValidationError) return EXIT.refused
  if (error instanceof ConflictError) return EXIT.conflict
  if (error instanceof NotFoundError) return EXIT.notFound
  if (error instanceof StartupError || error instanceof StorageError) return EXIT.storeUnusable
  return EXIT.refused
}
