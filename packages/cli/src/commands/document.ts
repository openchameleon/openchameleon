import { NotFoundError, OpenChameleon, ValidationError } from 'openchameleon'
import type { ManagementHandle } from 'openchameleon'
import { instanceKey, isValidName, type IStorageAdapter } from 'openchameleon/adapter-kit'
import { pin } from '../pinned-store.js'

/** One instance's document from a single read. */
export interface OpenDocument {
  /** Answers from that read. */
  readonly handle: ManagementHandle
  readonly key: string
  readonly bytes: Uint8Array
}

/**
 * Read an instance's document once, for a command that only reads. A bad name is `INVALID_NAME`, a
 * store or document problem is the library's `StartupError`, and no document is `NOT_FOUND`, whose
 * message leaves the name out when `nameless`: `explain` takes a user's id, which swapped arguments
 * would put there.
 */
export async function openDocument(
  storage: () => Promise<IStorageAdapter>,
  name: string,
  { nameless = false }: { readonly nameless?: boolean } = {},
): Promise<OpenDocument> {
  if (!isValidName(name)) {
    throw new ValidationError(
      'INVALID_NAME',
      "an instance name must be 1 to 64 characters, start with a lowercase letter or digit, and use only lowercase letters, digits, '_' and '-'",
    )
  }
  const key = instanceKey(name) as string
  const pinned = await pin(await storage(), key)
  const handle = await OpenChameleon.manage(name, { storage: pinned.adapter })
  if (pinned.bytes === undefined) {
    throw new NotFoundError(
      'NOT_FOUND',
      `the instance ${nameless ? '' : `'${name}' `}has no document in this store: run openchameleon list`,
    )
  }
  return { handle, key, bytes: pinned.bytes }
}
