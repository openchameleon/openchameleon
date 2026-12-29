import { describe, expect, it } from 'vitest'
import {
  ChameleonError,
  ConflictError,
  ERROR_CODES,
  InvalidSplitTableError,
  NotFoundError,
  StartupError,
  StorageError,
  ValidationError,
  type ErrorCode,
} from '@/core/errors.js'

type ErrorClass = new (
  code: never,
  message: string,
  options?: { cause?: unknown },
) => ChameleonError

const classes: Record<keyof typeof ERROR_CODES, ErrorClass> = {
  StartupError,
  ValidationError,
  ConflictError,
  NotFoundError,
  StorageError,
}

/** Which class each code belongs to, written out from the library API's error table, so moving a code
 * to another class fails as surely as adding or removing one. */
const specClassOf: Record<keyof typeof ERROR_CODES, readonly string[]> = {
  StartupError: [
    'CLOSED',
    'INVALID_DOCUMENT',
    'NOT_READY',
    'STORE_ACCESS_DENIED',
    'STORE_UNREACHABLE',
    'UNKNOWN_FORMAT_VERSION',
  ],
  ValidationError: [
    'ANOTHER_EXPERIMENT_LIVE',
    'CONTINUE_FROM_MISMATCH',
    'DEFAULT_MISMATCH',
    'DOCUMENT_TOO_LARGE',
    'EXPERIMENT_EXISTS',
    'EXPERIMENT_IS_LIVE',
    'FORCE_UNRESOLVED',
    'INVALID_NAME',
    'INVALID_PAYLOAD',
    'INVALID_SPLIT_TABLE',
    'INVALID_STATE',
    'LIVE_CHANGE_REFUSED',
    'LOCALES_INCOMPLETE',
    'NOT_ARCHIVED',
  ],
  ConflictError: ['CONFLICT'],
  NotFoundError: ['NOT_FOUND'],
  StorageError: ['CONDITIONAL_WRITES_UNSUPPORTED', 'STORAGE_FAILED'],
}

describe('error classes', () => {
  it('hold exactly the codes the specs give each class', () => {
    const actual = Object.fromEntries(
      Object.entries(ERROR_CODES).map(([cls, codes]) => [cls, [...codes].sort()]),
    )
    const expected = Object.fromEntries(
      Object.entries(specClassOf).map(([cls, codes]) => [cls, [...codes].sort()]),
    )
    expect(actual).toEqual(expected)
  })
})

/** The codes the library API's error table lists, written out so a drift in either direction fails. */
const specCodes = [
  'ANOTHER_EXPERIMENT_LIVE',
  'CLOSED',
  'CONDITIONAL_WRITES_UNSUPPORTED',
  'CONFLICT',
  'CONTINUE_FROM_MISMATCH',
  'DEFAULT_MISMATCH',
  'DOCUMENT_TOO_LARGE',
  'EXPERIMENT_EXISTS',
  'EXPERIMENT_IS_LIVE',
  'FORCE_UNRESOLVED',
  'INVALID_DOCUMENT',
  'INVALID_NAME',
  'INVALID_PAYLOAD',
  'INVALID_SPLIT_TABLE',
  'INVALID_STATE',
  'LIVE_CHANGE_REFUSED',
  'LOCALES_INCOMPLETE',
  'NOT_ARCHIVED',
  'NOT_FOUND',
  'NOT_READY',
  'STORAGE_FAILED',
  'STORE_ACCESS_DENIED',
  'STORE_UNREACHABLE',
  'UNKNOWN_FORMAT_VERSION',
]

const entries = Object.entries(ERROR_CODES).flatMap(([className, codes]) =>
  codes.map((code) => [code, className] as const),
)

describe('error codes', () => {
  it('are exactly the codes the specs list, each in one class', () => {
    expect(entries.map(([code]) => code).sort()).toEqual(specCodes)
  })

  it.each(entries)('%s is raised as a %s', (code, className) => {
    const cause = new Error('lower-level failure')
    const Class = classes[className as keyof typeof classes]
    const error = new Class(code as never, 'a message', { cause })

    expect(error).toBeInstanceOf(Class)
    expect(error).toBeInstanceOf(ChameleonError)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe(code)
    expect(error.name).toBe(className)
    expect(error.message).toBe('a message')
    expect(error.cause).toBe(cause)
  })
})

describe('error class chain', () => {
  it('puts every class under ChameleonError and Error, and none under another', () => {
    for (const [name, Class] of Object.entries(classes)) {
      const error = new Class(ERROR_CODES[name as keyof typeof ERROR_CODES][0] as never, 'x')
      expect(error).toBeInstanceOf(ChameleonError)
      expect(error).toBeInstanceOf(Error)
      for (const [otherName, Other] of Object.entries(classes)) {
        if (otherName !== name) expect(error).not.toBeInstanceOf(Other)
      }
    }
  })

  it('puts the split-table error under ValidationError with its own name and code', () => {
    const cause = new Error('boom')
    const error = new InvalidSplitTableError('bad table', { cause })

    expect(error).toBeInstanceOf(InvalidSplitTableError)
    expect(error).toBeInstanceOf(ValidationError)
    expect(error).toBeInstanceOf(ChameleonError)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('INVALID_SPLIT_TABLE')
    expect(error.name).toBe('InvalidSplitTableError')
    expect(error.cause).toBe(cause)
  })

  it('has no cause when none is given', () => {
    expect(new ChameleonError('CONFLICT', 'x').cause).toBeUndefined()
    expect('cause' in new ChameleonError('CONFLICT', 'x')).toBe(false)
  })

  it('lets a caller branch on code', () => {
    const code: ErrorCode = new NotFoundError('NOT_FOUND', 'missing').code
    expect(code).toBe('NOT_FOUND')
  })
})
