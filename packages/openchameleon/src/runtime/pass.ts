import type { DocumentLimits } from '../core/document.js'
import type { IStorageAdapter } from '../storage/adapter.js'
import { instanceNameFromKey } from '../storage/instance-keys.js'
import { forEachLimit, loadDocument } from './documents.js'
import type { Loaded, StoreFailure } from './documents.js'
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
      /** The order number of the moment the pass asked the store about this instance. */
      readonly askedAt: (name: string) => number
      /** The entries the pass started from: a write that lands during the pass replaces one of them. */
      readonly base: ReadonlyMap<string, SnapshotEntry>
      readonly entries: ReadonlyMap<string, SnapshotEntry>
      readonly changed: readonly string[]
      readonly removed: readonly string[]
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
  /** What the server holds, taken before the store is asked. */
  readonly current: ReadonlyMap<string, SnapshotEntry>
  /** The documents refused before. */
  readonly refused: ReadonlyMap<string, RefusedDocument>
  /** Numbers the moments the store is asked, in the order they come. */
  readonly nextOrder: () => number
  /** True once the pass was given up: no further read starts. */
  readonly stopped: () => boolean
  /** Told once how to get what the pass has found so far, for a pass that is given up half way. */
  readonly reading: (soFar: () => Pass) => void
}

/** What is known before any document is read. */
interface Plan {
  readonly askedAt: number
  /** The names to account for, each with the version a listing showed for it. */
  readonly versions: ReadonlyMap<string, string | undefined>
  readonly skipped: readonly string[]
  /** The unchanged documents that were refused before. */
  readonly remembered: ReadonlyMap<string, RefusedDocument>
  readonly toRead: readonly string[]
}

/** One listing of the store, then a read of each document that is new or changed. */
export async function readListed(input: PassInput): Promise<Pass> {
  const { adapter, limits, current, refused } = input
  const askedAt = input.nextOrder()
  let listed
  try {
    listed = await adapter.list('', { maxBytes: limits.maxDocumentBytes })
  } catch (cause) {
    return { ok: false, failure: 'failed', cause }
  }
  if (!listed.ok) return { ok: false, failure: listed.kind }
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
  return readDocuments(input, { askedAt, versions, skipped: skipped.sort(), remembered, toRead })
}

/** One read of each instance in `asked`, and no listing: an unchanged document sends no bytes. */
export async function readAsked(input: PassInput, asked: ReadonlySet<string>): Promise<Pass> {
  const toRead = [...asked].sort()
  const pass = await readDocuments(input, {
    askedAt: input.nextOrder(),
    versions: new Map(toRead.map((name) => [name, undefined])),
    skipped: [],
    remembered: new Map(),
    toRead,
  })
  // As with a listing that shows nothing: every document gone at once is a wrong place, not a clean-up.
  const emptied = pass.ok && input.current.size > 0 && toRead.length > 0 && pass.listed.size === 0
  return emptied ? { ok: false, failure: 'empty' } : pass
}

async function readDocuments(input: PassInput, plan: Plan): Promise<Pass> {
  const { adapter, limits, current, refused } = input
  const results = new Map<string, Loaded>()
  const askedAt = new Map<string, number>()
  const soFar = (): Pass => assemble(input, plan, results, askedAt)
  input.reading(soFar)
  await forEachLimit(
    plan.toRead,
    READ_CONCURRENCY,
    async (name) => {
      askedAt.set(name, input.nextOrder())
      const before = refused.get(name)
      const known = before?.version ?? current.get(name)?.version
      const loaded = await loadDocument(adapter, name, known, limits)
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
  askedAt: ReadonlyMap<string, number>,
): Pass {
  const { versions, skipped, remembered, toRead } = plan
  const entries = new Map(current)
  const listed = new Set([...versions.keys(), ...skipped])
  const changed: string[] = []
  const removed: string[] = []
  for (const name of current.keys()) {
    if (versions.has(name)) continue
    entries.delete(name)
    removed.push(name)
  }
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
        entries.set(name, loaded.entry)
        changed.push(name)
        break
      case 'gone':
        listed.delete(name)
        if (entries.delete(name)) removed.push(name)
        break
      case 'refused':
        refused.push({ name, loaded })
        // The version of the bytes that were read, when the store gives it: the listing's may be of a
        // good document that was being written again, and must not be remembered as refused.
        refusedVersions.set(name, { version: loaded.version ?? versions.get(name), loaded })
        break
      case 'unchanged':
        break
    }
  }
  refused.sort((a, b) => (a.name < b.name ? -1 : 1))
  return {
    ok: true,
    askedAt: (name) => askedAt.get(name) ?? plan.askedAt,
    base: current,
    entries,
    changed,
    removed: removed.sort(),
    refused,
    refusedVersions,
    skipped,
    listed,
    unread,
    ...(failed === undefined ? {} : { failed }),
  }
}
