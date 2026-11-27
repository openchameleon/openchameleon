import { parseDocument } from '@/core/document.js'
import type { StoredDocument } from '@/core/document.js'
import { openManagement } from '@/runtime/management.js'
import type { ManagementHandle } from '@/runtime/types.js'
import { instanceKey } from '@/storage/adapter-kit.js'
import { startHarness } from './runtime-kit.js'
import type { ControlledAdapter, Harness } from './runtime-kit.js'

export const DEFAULT = { layout: 'classic', trialDays: 7 }
export const control = { name: 'control', data: DEFAULT }
export const slideshow = { name: 'slideshow', data: { layout: 'slideshow', trialDays: 7 } }

/** The three ways to hold the management calls, each on the instance called `paywall`. */
export interface HandleKind {
  readonly label: string
  readonly make: (h: Harness) => Promise<ManagementHandle<typeof DEFAULT>>
}

export const HANDLE_KINDS: readonly HandleKind[] = [
  {
    label: 'a getInstance handle',
    make: (h) => Promise.resolve(h.runtime.getInstance('paywall', { default: DEFAULT })),
  },
  {
    label: 'chameleon.manage(name)',
    make: (h) => Promise.resolve(h.runtime.manage('paywall') as ManagementHandle<typeof DEFAULT>),
  },
  {
    label: 'the static manage(name, { storage })',
    make: async (h) =>
      (await openManagement(
        'paywall',
        { storage: h.adapter },
        { clock: h.clock },
      )) as ManagementHandle<typeof DEFAULT>,
  },
]

/** The instance's document as the store holds it now, or `null` when it has none. */
export async function stored(
  adapter: ControlledAdapter,
  name = 'paywall',
): Promise<StoredDocument | null> {
  const read = await adapter.read(instanceKey(name) as string, { maxBytes: 1_000_000 })
  if (!read.ok || read.status !== 'found') return null
  const parsed = parseDocument(read.bytes)
  if (!parsed.ok) throw new Error('the stored document does not parse')
  return parsed.document
}

/** The store's raw bytes for the instance, as text, to prove a refused call wrote nothing. */
export async function storedText(adapter: ControlledAdapter, name = 'paywall'): Promise<string> {
  const read = await adapter.read(instanceKey(name) as string, { maxBytes: 1_000_000 })
  return read.ok && read.status === 'found' ? new TextDecoder().decode(read.bytes) : '<none>'
}

/** A harness with no documents. */
export const emptyHarness = (): Promise<Harness> => startHarness()
