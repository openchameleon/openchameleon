import { createHash } from 'node:crypto'

/**
 * The `configVersion` of a stored document: the SHA-256 of its bytes as lowercase hex. It is the
 * same on every store and is never written inside the document.
 */
export function configVersion(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
