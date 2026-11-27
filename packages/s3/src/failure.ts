import type {
  ListResult,
  ReadResult,
  StorageFailureKind,
  WriteResult,
} from 'openchameleon/adapter-kit'

type KindOf<R> = R extends { ok: false; kind: infer K } ? K : never

/** The parts of an SDK error the mapping reads. Anything can be thrown, so every part is optional. */
interface ErrorFacts {
  readonly name: string
  readonly status: number | undefined
  readonly codes: readonly string[]
}

const ACCESS_DENIED_NAMES = new Set([
  'AccessDenied',
  'AllAccessDisabled',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'ExpiredToken',
  'InvalidToken',
  'AccountProblem',
  'CredentialsProviderError',
])

const UNREACHABLE_NAMES = new Set([
  'NoSuchBucket',
  'TimeoutError',
  'RequestTimeout',
  'UnknownEndpoint',
  // A bucket in another region: S3 answers 301 or 400 naming the right one.
  'PermanentRedirect',
  'AuthorizationHeaderMalformed',
  'NetworkingError',
])

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
])

function factsOf(error: unknown): ErrorFacts {
  if (typeof error !== 'object' || error === null) return { name: '', status: undefined, codes: [] }
  const record = error as Record<string, unknown>
  const metadata = record.$metadata as { httpStatusCode?: unknown } | undefined
  const codes: string[] = []
  // A connection error carries its code on itself or on its cause, sometimes nested.
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') codes.push(code)
    current = (current as { cause?: unknown }).cause
  }
  return {
    name: typeof record.name === 'string' ? record.name : '',
    status: typeof metadata?.httpStatusCode === 'number' ? metadata.httpStatusCode : undefined,
    codes,
  }
}

/** What a call was doing, since a missing key means different things to a read and a write. */
export type CallKind = 'read' | 'write' | 'list'

/**
 * The one failure kind for an error the SDK threw. Decided from the error's `name`, its HTTP
 * status and any connection code, never from its message, which can carry a key or a bucket name.
 * Anything not recognised is `failed`.
 */
export function failureKindOf(error: unknown, call: 'read'): KindOf<ReadResult>
export function failureKindOf(error: unknown, call: 'write'): KindOf<WriteResult>
export function failureKindOf(error: unknown, call: 'list'): KindOf<ListResult>
export function failureKindOf(error: unknown, call: CallKind): StorageFailureKind
export function failureKindOf(error: unknown, call: CallKind): StorageFailureKind {
  const { name, status, codes } = factsOf(error)
  if (UNREACHABLE_NAMES.has(name) || codes.some((code) => UNREACHABLE_CODES.has(code))) {
    return 'unreachable'
  }
  if (ACCESS_DENIED_NAMES.has(name) || status === 403 || status === 401) return 'accessDenied'
  // A body the store refuses for its size: S3's `EntityTooLarge`, or a 413 from a proxy or store.
  if (call === 'write' && (name === 'EntityTooLarge' || status === 413)) return 'tooLarge'
  // A conditional write: the precondition failed, a competing write is in flight, or the object
  // the write was conditioned on is not there. All three mean the version is no longer current.
  if (call === 'write') {
    const conflict =
      name === 'PreconditionFailed' ||
      name === 'ConditionalRequestConflict' ||
      name === 'NoSuchKey' ||
      name === 'NotFound' ||
      status === 412 ||
      status === 409 ||
      status === 404
    return conflict ? 'conflict' : 'failed'
  }
  if (call === 'read' && (name === 'NoSuchKey' || name === 'NotFound' || status === 404)) {
    return 'notFound'
  }
  return 'failed'
}

/** True when the error is the SDK's answer to a read whose `IfNoneMatch` equals the stored ETag. */
export function isNotModified(error: unknown): boolean {
  const { name, status } = factsOf(error)
  return status === 304 || name === 'NotModified'
}
