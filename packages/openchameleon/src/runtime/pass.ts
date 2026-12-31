import type { DocumentLimits } from '../core/document.js'
import type { IStorageAdapter } from '../storage/adapter.js'
import { instanceNameFromKey } from '../storage/instance-keys.js'
import { forEachLimit, loadDocument } from './documents.js'
import type { Loaded, Seen, StoreFailure } from './documents.js'
import type { SnapshotEntry } from './snapshot.js'

/** Documents read at once. */
const READ_CONCURRENCY = 8

/** Why a whole pass applied nothing: the store failed, or it has no document while some are held. */
export type PassFailure = StoreFailure | 'empty'

interface ReadFailure {
  readonly failure: StoreFailure
  readonly cause?: unknown
}

/** A document that was refused, and the version it was refused at, when the store gave one. */
export interface RefusedDocument {
  readonly version: string | undefined
  readonly loaded: Loaded
}

/** What one pass over the store found. It applies nothing. */
export type Pass =
  | { readonly ok: false; readonly failure: PassFailure; readonly cause?: unknown }
  | {
      readonly ok: true
      /** The documents that are new or changed, by instance name. */
      readonly changed: ReadonlyMap<string, SnapshotEntry>
      /** The instances held that have no document any more. */
      readonly removed: readonly string[]
      /** When the store was asked about an instance in `changed` or `removed`, and answered. */
      readonly seen: (name: string) => Seen
      /** Every document the store has that is refused: new refusals and ones remembered. */
      readonly refused: readonly { readonly name: string; readonly loaded: Loaded }[]
      /** The refused documents' versions, kept so an unchanged one is not downloaded again. */
      readonly refusedVersions: ReadonlyMap<string, RefusedDocument>
      /** The instances whose stored name the adapter skipped because it is not a regular file. */
      readonly skipped: readonly string[]
      /** Every name the store was seen to have, skipped and unread ones included. */
      readonly listed: ReadonlySet<string>
      /** The documents that could not be read; each keeps its last good copy, if it has one. */
      readonly unread: readonly string[]
      /** The first read that failed. */
      readonly failed?: ReadFailure
    }

/** What a pass needs from the server that makes it. */
export interface PassInput {
  readonly adapter: IStorageAdapter
  readonly limits: DocumentLimits
  /** What the server holds when the pass begins. */
  readonly current: ReadonlyMap<string, SnapshotEntry>
  /** The documents refused before. */
  readonly refused: ReadonlyMap<string, RefusedDocument>
  /** Numbers the moments the store is asked and answers, in the order they come. */
  readonly nextOrder: () => number
  /** True once the pass was given up: no further read starts. */
  readonly stopped: () => boolean
  /** Told once how to get what the pass has found so far, for a pass that is given up half way. */
  readonly reading: (soFar: () => Pass) => void
}

/** What is known before any document is read. */
interface Plan {
  /** What a listing showed: each document's version. Absent when the store was not listed. */
  readonly listing?: { readonly versions: ReadonlyMap<string, string>; readonly seen: Seen }
  readonly skipped: readonly string[]
  /** The unchanged documents that were refused before. */
  readonly remembered: ReadonlyMap<string, RefusedDocument>
  readonly toRead: readonly string[]
}

/** One listing of the store, then a read of each document that is new or changed. */
export async function readListed(input: PassInput): Promise<Pass> {
  const { adapter, limits, current, refused } = input
  const asked = input.nextOrder()
  let listed
  try {
    listed = await adapter.list('', { maxBytes: limits.maxDocumentBytes })
  } catch (cause) {
    return { ok: false, failure: 'failed', cause }
  }
  if (!listed.ok) return { ok: false, failure: listed.kind }
  const seen = { asked, answered: input.nextOrder() }
  const skipped: string[] = []
  for (const key of listed.skipped ?? []) {
    const name = instanceNameFromKey(key)
    if (name !== null) skipped.push(name)
  }
  const versions = new Map<string, string>()
  for (const { key, version } of listed.entries) {
    const name = instanceNameFromKey(key)
    if (name !== null) versions.set(name, version)
  }
  // A wrong bucket, prefix or folder lists cleanly and holds nothing: keep what is held.
  // A skipped name that is not held says nothing about the documents that are.
  if (current.size > 0 && versions.size === 0 && !skipped.some((name) => current.has(name))) {
    return { ok: false, failure: 'empty' }
  }
  const remembered = new Map<string, RefusedDocument>()
  const toRead: string[] = []
  for (const [name, version] of [...versions].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (current.get(name)?.version === version) continue
    const known = refused.get(name)
    if (known !== undefined && known.version === version) remembered.set(name, known)
    else toRead.push(name)
  }
  const listing = { versions, seen }
  return readDocuments(input, { listing, skipped: skipped.sort(), remembered, toRead })
}

/** One read of each instance in `asked`, and no listing: an unchanged document sends no bytes. */
export async function readAsked(input: PassInput, asked: ReadonlySet<string>): Promise<Pass> {
  return readDocuments(input, { skipped: [], remembered: new Map(), toRead: [...asked].sort() })
}

async function readDocuments(input: PassInput, plan: Plan): Promise<Pass> {
  const { adapter, limits, current, refused } = input
  const results = new Map<string, Loaded>()
  const seen = new Map<string, Seen>()
  const soFar = (): Pass => assemble(input, plan, results, seen)
  input.reading(soFar)
  await forEachLimit(
    plan.toRead,
    READ_CONCURRENCY,
    async (name) => {
      const asked = input.nextOrder()
      const before = refused.get(name)
      const known = before?.version ?? current.get(name)?.version
      const loaded = await loadDocument(adapter, name, known, limits)
      seen.set(name, { asked, answered: input.nextOrder() })
      // Unchanged since it was refused: refused still.
      const same = loaded.kind === 'unchanged' && before?.version !== undefined
      results.set(name, same ? before.loaded : loaded)
    },
    input.stopped,
  )
  return soFar()
}

/** The pass as far as its reads got: a document with no result counts as unread. */
function assemble(
  { current }: PassInput,
  plan: Plan,
  results: ReadonlyMap<string, Loaded>,
  seen: ReadonlyMap<string, Seen>,
): Pass {
  const { listing, skipped, remembered, toRead } = plan
  const listed = new Set([...(listing?.versions.keys() ?? toRead), ...skipped])
  const changed = new Map<string, SnapshotEntry>()
  const removed =
    listing === undefined ? [] : [...current.keys()].filter((name) => !listing.versions.has(name))
  const refusedVersions = new Map(remembered)
  const refused = [...remembered].map(([name, { loaded }]) => ({ name, loaded }))
  const unread: string[] = []
  let failed: ReadFailure | undefined
  for (const name of toRead) {
    const loaded = results.get(name)
    if (loaded === undefined || loaded.kind === 'failed') {
      unread.push(name)
      failed ??=
        loaded === undefined
          ? { failure: 'unreachable', cause: new Error('the store did not answer in time') }
          : {
              failure: loaded.failure,
              ...(loaded.cause === undefined ? {} : { cause: loaded.cause }),
            }
      continue
    }
    switch (loaded.kind) {
      case 'ok':
        // Not when it is held again already: refreshInstance was faster, or the old bytes are back.
        if (loaded.entry.version !== current.get(name)?.version) changed.set(name, loaded.entry)
        break
      case 'gone':
        if (listing === undefined) listed.delete(name)
        if (current.has(name)) removed.push(name)
        break
      case 'refused':
        refused.push({ name, loaded })
        // The version of the bytes that were read, when the store gives it: the listing's may be of a
        // good document that was being written again, and must not be remembered as refused.
        refusedVersions.set(name, {
          version: loaded.version ?? listing?.versions.get(name),
          loaded,
        })
        break
      case 'unchanged':
        break
    }
  }
  // As with a listing that shows nothing: held documents that go when no other one is seen to be
  // there are a sign of a wrong place, not of a clean-up. One that could not be read may be there.
  if (listing === undefined && removed.length > 0 && listed.size === unread.length) {
    return { ok: false, ...(failed ?? { failure: 'empty' }) }
  }
  refused.sort((a, b) => (a.name < b.name ? -1 : 1))
  return {
    ok: true,
    changed,
    removed: removed.sort(),
    seen: (name) => seen.get(name) ?? (listing as NonNullable<Plan['listing']>).seen,
    refused,
    refusedVersions,
    skipped,
    listed,
    unread,
    ...(failed === undefined ? {} : { failed }),
  }
}
