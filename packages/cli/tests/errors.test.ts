import { describe, expect, it } from 'vitest'
import {
  ConflictError,
  InvalidSplitTableError,
  NotFoundError,
  StartupError,
  StorageError,
  ValidationError,
} from 'openchameleon'
import { EXIT, RefusedError, UsageError, failureOf } from '@/errors.js'

describe('the exit codes are the documented table', () => {
  it('has the values 0, 1, 2, 3, 4 and 64', () => {
    expect(EXIT).toEqual({
      ok: 0,
      refused: 1,
      conflict: 2,
      notFound: 3,
      storeUnusable: 4,
      usage: 64,
    })
  })
})

describe('every error class maps to its exit code', () => {
  it.each([
    [
      'a ValidationError is refused (1)',
      new ValidationError('INVALID_PAYLOAD', 'm'),
      1,
      'INVALID_PAYLOAD',
    ],
    [
      'DOCUMENT_TOO_LARGE is refused (1)',
      new ValidationError('DOCUMENT_TOO_LARGE', 'm'),
      1,
      'DOCUMENT_TOO_LARGE',
    ],
    [
      'an InvalidSplitTableError is refused (1)',
      new InvalidSplitTableError('m'),
      1,
      'INVALID_SPLIT_TABLE',
    ],
    ['a ConflictError is a conflict (2)', new ConflictError('CONFLICT', 'm'), 2, 'CONFLICT'],
    ['a NotFoundError is not found (3)', new NotFoundError('NOT_FOUND', 'm'), 3, 'NOT_FOUND'],
    [
      'a StartupError is a store problem (4)',
      new StartupError('STORE_UNREACHABLE', 'm'),
      4,
      'STORE_UNREACHABLE',
    ],
    [
      'a StorageError is a store problem (4)',
      new StorageError('STORAGE_FAILED', 'm'),
      4,
      'STORAGE_FAILED',
    ],
    ['a UsageError is wrong usage (64)', new UsageError('m'), 64, 'USAGE'],
    ['a RefusedError is refused (1)', new RefusedError('m'), 1, 'INVALID_FILE'],
  ])('%s', (_name, error, exitCode, code) => {
    expect(failureOf(error)).toEqual({ code, message: 'm', exitCode })
  })

  it('reports anything else as an unexpected error, refused (1), with its message', () => {
    expect(failureOf(new RangeError('boom'))).toEqual({
      code: 'UNEXPECTED',
      message: 'unexpected error: boom',
      exitCode: 1,
    })
    expect(failureOf('text')).toMatchObject({
      code: 'UNEXPECTED',
      message: 'unexpected error: text',
    })
  })
})
