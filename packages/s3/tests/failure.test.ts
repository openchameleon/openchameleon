import { describe, expect, it } from 'vitest'
import { failureKindOf, isNotModified, type CallKind } from '@/failure.js'
import { sdkError } from './helpers/fake-s3-client.js'

const withCode = (code: string): Error => Object.assign(new Error('x'), { code })
const withCause = (code: string): Error =>
  Object.assign(new Error('fetch failed'), { cause: withCode(code) })

describe('each failure kind, from a crafted SDK error', () => {
  const cases: [string, unknown, CallKind, string][] = [
    ['AccessDenied 403', sdkError('AccessDenied', 403), 'read', 'accessDenied'],
    ['a bare 403', sdkError('Forbidden', 403), 'list', 'accessDenied'],
    ['InvalidAccessKeyId', sdkError('InvalidAccessKeyId', 400), 'write', 'accessDenied'],
    ['ExpiredToken', sdkError('ExpiredToken', 400), 'read', 'accessDenied'],
    ['SignatureDoesNotMatch', sdkError('SignatureDoesNotMatch', 403), 'list', 'accessDenied'],
    [
      'a bucket in another region (301 PermanentRedirect)',
      sdkError('PermanentRedirect', 301),
      'read',
      'unreachable',
    ],
    [
      'a bucket in another region (400 AuthorizationHeaderMalformed)',
      sdkError('AuthorizationHeaderMalformed', 400),
      'write',
      'unreachable',
    ],
    ['a plain 400 for another reason', sdkError('InvalidRequest', 400), 'read', 'failed'],
    ['a plain 301 for another reason', sdkError('MovedPermanently', 301), 'list', 'failed'],
    ['missing credentials', sdkError('CredentialsProviderError', 0), 'list', 'accessDenied'],
    ['NoSuchBucket', sdkError('NoSuchBucket', 404), 'read', 'unreachable'],
    ['NoSuchBucket on a write', sdkError('NoSuchBucket', 404), 'write', 'unreachable'],
    ['NoSuchBucket on a list', sdkError('NoSuchBucket', 404), 'list', 'unreachable'],
    ['ECONNREFUSED', withCode('ECONNREFUSED'), 'read', 'unreachable'],
    ['ENOTFOUND (DNS)', withCode('ENOTFOUND'), 'list', 'unreachable'],
    ['a connection error on the cause', withCause('ECONNRESET'), 'write', 'unreachable'],
    ['a timeout', sdkError('TimeoutError', 0), 'read', 'unreachable'],
    ['NoSuchKey on a read', sdkError('NoSuchKey', 404), 'read', 'notFound'],
    ['a bare 404 on a read', sdkError('NotFound', 404), 'read', 'notFound'],
    ['PreconditionFailed on a write', sdkError('PreconditionFailed', 412), 'write', 'conflict'],
    [
      'ConditionalRequestConflict',
      sdkError('ConditionalRequestConflict', 409),
      'write',
      'conflict',
    ],
    ['NoSuchKey on a conditional write', sdkError('NoSuchKey', 404), 'write', 'conflict'],
    ['EntityTooLarge', sdkError('EntityTooLarge', 400), 'write', 'tooLarge'],
    ['a 413 from a proxy or store', sdkError('Unknown', 413), 'write', 'tooLarge'],
    ['EntityTooLarge', sdkError('EntityTooLarge', 400), 'read', 'failed'],
    ['a 413', sdkError('Unknown', 413), 'read', 'failed'],
    ['a 413', sdkError('Unknown', 413), 'list', 'failed'],
    ['an internal error', sdkError('InternalError', 500), 'read', 'failed'],
    ['SlowDown', sdkError('SlowDown', 503), 'write', 'failed'],
    ['NoSuchKey on a list', sdkError('NoSuchKey', 404), 'list', 'failed'],
    ['a 412 on a read', sdkError('PreconditionFailed', 412), 'read', 'failed'],
    ['a plain Error', new Error('boom'), 'read', 'failed'],
    ['a string', 'text', 'write', 'failed'],
    ['null', null, 'list', 'failed'],
  ]
  for (const [label, error, call, kind] of cases) {
    it(`${label} on a ${call} is ${kind}`, () => {
      expect(failureKindOf(error, call)).toBe(kind)
    })
  }
})

describe('isNotModified', () => {
  it('recognises the SDK answer to a matching IfNoneMatch', () => {
    expect(isNotModified(sdkError('NotModified', 304))).toBe(true)
    expect(isNotModified(sdkError('Other', 304))).toBe(true)
    expect(isNotModified(sdkError('NoSuchKey', 404))).toBe(false)
    expect(isNotModified(null)).toBe(false)
  })
})
