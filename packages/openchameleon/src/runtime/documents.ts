import { createHash } from 'node:crypto'
import { DEFAULT_MAX_DOCUMENT_BYTES, parseDocument } from '../core/document.js'
import type { DocumentProblem, StoredDocument } from '../core/document.js'
import { viewOf } from '../core/lifecycle.js'
import { instanceKey } from '../storage/instance-keys.js'
import type { IStorageAdapter, ReadResult } from '../storage/adapter.js'
import type { HeldExperiment, SnapshotEntry } from './snapshot.js'

/** How a store call failed, for the failures that are not about one document's content. */
export type StoreFailure = 'accessDenied' | 'unreachable' | 'failed'

/** What `create` and `manage` say for a store that cannot be reached. It names no location. */
export const UNREACHABLE_MESSAGE =
  'the store could not be reached or read: check that the bucket or folder exists (the file adapter never creates its folder)'

/** What reading one instance's document came to. */
export type Loaded =
  | { readonly kind: 'ok'; readonly entry: SnapshotEntry }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'gone' }
  | {
      readonly kind: 'refused'
      readonly problem: Pick<DocumentProblem, 'rule' | 'message' | 'path'>
      /** The document's size when its bytes were read; unknown when the adapter stopped early. */
      readonly sizeBytes?: number
    }
  | { readonly kind: 'failed'; readonly failure: StoreFailure; readonly cause?: unknown }

/** What reading and parsing one instance's document came to: `Loaded` with the document itself. */
export type Fetched =
  | {
      readonly kind: 'found'
      readonly document: StoredDocument
      readonly version: string
      readonly bytes: Uint8Array
    }
  | Exclude<Loaded, { readonly kind: 'ok' }>

/** The `maxDocumentBytes` option, checked: a positive integer, the default when absent. */
export function checkedMaxDocumentBytes(value: number | undefined): number {
  const limit = value ?? DEFAULT_MAX_DOCUMENT_BYTES
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('maxDocumentBytes must be a positive integer')
  }
  return limit
}

/** The experiments a server holds for a document: every one that is not archived, with its replayed view. */
export function heldExperiments(document: StoredDocument): readonly HeldExperiment[] {
  return document.experiments
    .map((experiment) => ({ experiment, view: viewOf(experiment) }))
    .filter((held) => held.view.state !== 'archived')
}

/** The snapshot entry for a document read or written at `version`. */
export function entryOf(
  name: string,
  document: StoredDocument,
  version: string,
  bytes: Uint8Array,
): SnapshotEntry {
  return {
    name,
    version,
    configVersion: createHash('sha256').update(bytes).digest('hex'),
    experiments: heldExperiments(document),
  }
}

/**
 * Read one instance's document and parse it. Every adapter outcome is mapped here: a document that
 * fails a check is `refused`, a missing one is `gone`, a store problem is `failed`, and anything the
 * adapter throws is `failed`. `known` is the version the caller already holds, so an unchanged
 * document sends no bytes.
 */
export async function readDocument(
  adapter: IStorageAdapter,
  name: string,
  known: string | undefined,
  maxDocumentBytes: number,
): Promise<Fetched> {
  const key = instanceKey(name) as string
  let result
  try {
    result = await adapter.read(key, {
      maxBytes: maxDocumentBytes,
      ...(known === undefined ? {} : { ifNoneMatch: known }),
    })
  } catch (cause) {
    return { kind: 'failed', failure: 'failed', cause }
  }
  try {
    return interpret(result, maxDocumentBytes)
  } catch (cause) {
    return { kind: 'failed', failure: 'failed', cause }
  }
}

/**
 * Read one instance's document and turn it into a snapshot entry, with archived experiments
 * dropped; the outcomes are those of {@link readDocument}.
 */
export async function loadDocument(
  adapter: IStorageAdapter,
  name: string,
  known: string | undefined,
  maxDocumentBytes: number,
): Promise<Loaded> {
  const fetched = await readDocument(adapter, name, known, maxDocumentBytes)
  if (fetched.kind !== 'found') return fetched
  try {
    return { kind: 'ok', entry: entryOf(name, fetched.document, fetched.version, fetched.bytes) }
  } catch (cause) {
    return { kind: 'failed', failure: 'failed', cause }
  }
}

/** Turn an answered read into a `Fetched`; throws when the answer is not a `ReadResult`. */
function interpret(result: ReadResult, maxDocumentBytes: number): Fetched {
  if (!result.ok) {
    switch (result.kind) {
      case 'notFound':
        return { kind: 'gone' }
      case 'tooLarge':
        return {
          kind: 'refused',
          problem: {
            rule: 'size',
            path: '',
            message: `the document is over the limit of ${maxDocumentBytes} bytes`,
          },
        }
      default:
        return { kind: 'failed', failure: result.kind }
    }
  }
  if (result.status === 'unchanged') return { kind: 'unchanged' }
  const parsed = parseDocument(result.bytes, { maxDocumentBytes })
  if (!parsed.ok) {
    return {
      kind: 'refused',
      problem: parsed.problem,
      ...(parsed.problem.rule === 'size' ? { sizeBytes: result.bytes.byteLength } : {}),
    }
  }
  return { kind: 'found', document: parsed.document, version: result.version, bytes: result.bytes }
}

/**
 * Run `work` over `items` with at most `limit` in flight, returning results in the items' order.
 * Once `stop()` is true no new item starts; the items never started are left `undefined`.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
  stop: () => boolean = () => false,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length && !stop()) {
      const index = next++
      results[index] = await work(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
