import { parseDocument } from '../core/document.js'
import type { DocumentLimits, DocumentProblem, StoredDocument } from '../core/document.js'
import { viewOf } from '../core/lifecycle.js'
import { configVersion } from '../storage/config-version.js'
import { instanceKey } from '../storage/instance-keys.js'
import type { IStorageAdapter, ReadResult } from '../storage/adapter.js'
import type { HeldExperiment, SnapshotEntry } from './snapshot.js'

/** How a store call failed, for the failures that are not about one document's content. */
export type StoreFailure = 'accessDenied' | 'unreachable' | 'failed'

/** What `create` and `manage` say for a store that cannot be reached. It names no location. */
export const UNREACHABLE_MESSAGE =
  'the store could not be reached or read: check the bucket name and region, or that the folder exists (the file adapter never creates its folder)'

/**
 * When the store was asked about an instance and when it answered, as order numbers. What one answer
 * says is surely newer than another only when it was asked for after the other had come: two
 * versions are hashes, and do not say which came first.
 */
export interface Seen {
  readonly asked: number
  readonly answered: number
}

/** When a write of this process was asked for and answered, and what it replaced. */
export interface Wrote extends Seen {
  /** The version of the document it replaced; `undefined` when there was none. */
  readonly replaced: string | undefined
}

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
      /** The version of the bytes that were read; unknown when the adapter stopped early. */
      readonly version?: string
    }
  | { readonly kind: 'failed'; readonly failure: StoreFailure; readonly cause?: unknown }

/** A document as the store holds it: what a call read or wrote. */
export interface StoredCopy {
  readonly document: StoredDocument
  /** The store's own version token. */
  readonly version: string
  /** The SHA-256 of the document's bytes. */
  readonly configVersion: string
}

/** What reading and parsing one instance's document came to: `Loaded` with the document itself. */
export type Fetched =
  ({ readonly kind: 'found' } & StoredCopy) | Exclude<Loaded, { readonly kind: 'ok' }>

/** The experiments a server holds for a document: every one that is not archived, with its replayed view. */
function heldExperiments(document: StoredDocument): readonly HeldExperiment[] {
  return document.experiments
    .map((experiment) => ({ experiment, view: viewOf(experiment) }))
    .filter((held) => held.view.state !== 'archived')
}

/** The snapshot entry for a document that was read or written. */
export function entryOf(name: string, copy: StoredCopy): SnapshotEntry {
  const { document, version, configVersion } = copy
  return { name, version, configVersion, experiments: heldExperiments(document) }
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
  limits: DocumentLimits,
): Promise<Fetched> {
  const key = instanceKey(name) as string
  let result
  try {
    result = await adapter.read(key, {
      maxBytes: limits.maxDocumentBytes,
      ...(known === undefined ? {} : { ifNoneMatch: known }),
    })
  } catch (cause) {
    return { kind: 'failed', failure: 'failed', cause }
  }
  try {
    return interpret(result, limits)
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
  limits: DocumentLimits,
): Promise<Loaded> {
  const fetched = await readDocument(adapter, name, known, limits)
  if (fetched.kind !== 'found') return fetched
  // An adapter that sends the bytes all the same: nothing has changed.
  if (fetched.version === known) return { kind: 'unchanged' }
  try {
    return { kind: 'ok', entry: entryOf(name, fetched) }
  } catch (cause) {
    return { kind: 'failed', failure: 'failed', cause }
  }
}

/** Turn an answered read into a `Fetched`; throws when the answer is not a `ReadResult`. */
function interpret(result: ReadResult, limits: DocumentLimits): Fetched {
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
            message: `the document is over the limit of ${limits.maxDocumentBytes} bytes`,
          },
        }
      default:
        return { kind: 'failed', failure: result.kind }
    }
  }
  if (result.status === 'unchanged') return { kind: 'unchanged' }
  const parsed = parseDocument(result.bytes, limits)
  if (!parsed.ok) {
    return {
      kind: 'refused',
      problem: parsed.problem,
      version: result.version,
      ...(parsed.problem.rule === 'size' ? { sizeBytes: result.bytes.byteLength } : {}),
    }
  }
  return {
    kind: 'found',
    document: parsed.document,
    version: result.version,
    configVersion: configVersion(result.bytes),
  }
}

/**
 * Run `work` over `items`, in order, with at most `limit` in flight. Once `stop()` is true no new
 * item starts.
 */
export async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
  stop: () => boolean,
): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length && !stop()) {
      await work(items[next++] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
