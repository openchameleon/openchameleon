/**
 * Every code each error class can carry. This table is the single source of truth: the code unions
 * and the classes below are derived from it, so a code exists in exactly one place.
 */
export const ERROR_CODES = {
  StartupError: [
    'STORE_UNREACHABLE',
    'STORE_ACCESS_DENIED',
    'UNKNOWN_FORMAT_VERSION',
    'INVALID_DOCUMENT',
    'NOT_READY',
    'CLOSED',
  ],
  ValidationError: [
    'INVALID_NAME',
    'INVALID_PAYLOAD',
    'DOCUMENT_TOO_LARGE',
    'INVALID_SPLIT_TABLE',
    'DEFAULT_MISMATCH',
    'FORCE_UNRESOLVED',
    'EXPERIMENT_EXISTS',
    'ANOTHER_EXPERIMENT_LIVE',
    'INVALID_STATE',
    'LIVE_CHANGE_REFUSED',
    'EXPERIMENT_IS_LIVE',
    'NOT_ARCHIVED',
    'CONTINUE_FROM_MISMATCH',
    'LOCALES_INCOMPLETE',
  ],
  ConflictError: ['CONFLICT'],
  NotFoundError: ['NOT_FOUND'],
  StorageError: ['STORAGE_FAILED', 'CONDITIONAL_WRITES_UNSUPPORTED'],
} as const

type CodesOf<K extends keyof typeof ERROR_CODES> = (typeof ERROR_CODES)[K][number]

export type StartupErrorCode = CodesOf<'StartupError'>
export type ValidationErrorCode = CodesOf<'ValidationError'>
export type ConflictErrorCode = CodesOf<'ConflictError'>
export type NotFoundErrorCode = CodesOf<'NotFoundError'>
export type StorageErrorCode = CodesOf<'StorageError'>

/** Every stable error code the library can raise. */
export type ErrorCode =
  StartupErrorCode | ValidationErrorCode | ConflictErrorCode | NotFoundErrorCode | StorageErrorCode

/** Optional second argument of every error: the lower-level failure that caused this one. */
export interface ChameleonErrorOptions {
  readonly cause?: unknown
}

/**
 * The base of every error the library raises. Callers branch on the stable `code`, which keeps
 * working when two copies of the package are loaded and `instanceof` cannot match across them.
 *
 * A message never carries a user's id, a payload or a key.
 */
export class ChameleonError<C extends ErrorCode = ErrorCode> extends Error {
  override readonly name: string = 'ChameleonError'
  readonly code: C

  constructor(code: C, message: string, options?: ChameleonErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** The store could not be used when the instance started. */
export class StartupError extends ChameleonError<StartupErrorCode> {
  override readonly name: string = 'StartupError'
}

/** A change or input was refused because it breaks a rule. */
export class ValidationError extends ChameleonError<ValidationErrorCode> {
  override readonly name: string = 'ValidationError'
}

/** Another write landed first. */
export class ConflictError extends ChameleonError<ConflictErrorCode> {
  override readonly name: string = 'ConflictError'
}

/** The experiment or instance does not exist. */
export class NotFoundError extends ChameleonError<NotFoundErrorCode> {
  override readonly name: string = 'NotFoundError'
}

/** A read or write failed after startup, or the adapter lacks a needed capability. */
export class StorageError extends ChameleonError<StorageErrorCode> {
  override readonly name: string = 'StorageError'
}

/** A split table that cannot be trusted to divide traffic correctly. */
export class InvalidSplitTableError extends ValidationError {
  override readonly name: string = 'InvalidSplitTableError'

  constructor(message: string, options?: ChameleonErrorOptions) {
    super('INVALID_SPLIT_TABLE', message, options)
  }
}
