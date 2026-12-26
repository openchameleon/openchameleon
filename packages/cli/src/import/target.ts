/** Reading the target store: the document an instance already has. */
import { StartupError, StorageError } from 'openchameleon'
import { instanceKey, type IStorageAdapter } from 'openchameleon/adapter-kit'

/** The most one document already in the target may hold when the import reads it. */
const EXISTING_MAX_BYTES = 8 * 1024 * 1024

/** What the target holds for an instance: the document and its version, or nothing. */
export async function readExisting(
  adapter: IStorageAdapter,
  instance: string,
): Promise<{ readonly bytes: Uint8Array; readonly version: string } | undefined> {
  const result = await adapter.read(instanceKey(instance) as string, {
    maxBytes: EXISTING_MAX_BYTES,
  })
  if (result.ok && result.status === 'found') {
    return { bytes: result.bytes, version: result.version }
  }
  if (!result.ok && result.kind === 'notFound') return undefined
  if (!result.ok && result.kind === 'accessDenied') {
    throw new StartupError(
      'STORE_ACCESS_DENIED',
      'the store refused the read: the credentials need read on the prefix',
    )
  }
  if (!result.ok && result.kind === 'unreachable') {
    throw new StartupError('STORE_UNREACHABLE', 'the store could not be reached')
  }
  throw new StorageError('STORAGE_FAILED', 'the store could not be read')
}
