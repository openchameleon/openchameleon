/** `--only`: which instances of the old store a run is about. */
import { UsageError } from '../errors.js'
import type { OldStore } from './read-old.js'

export interface Selection {
  /** Whether the run is about this instance. Without `--only`, every instance is. */
  readonly asks: (folder: string) => boolean
  /** Whether its files are needed: it is asked for, or a `--skip` may name one of its records. */
  readonly reads: (folder: string) => boolean
}

export function selectionOf(
  only: ReadonlySet<string> | undefined,
  skips: readonly string[],
): Selection {
  const asks = (folder: string): boolean => only?.has(folder) ?? true
  return {
    asks,
    reads: (folder) => asks(folder) || skips.some((value) => value.startsWith(`${folder}/`)),
  }
}

/** The part of the old store the run is about. `folders` keeps every name. */
export function askedPart(old: OldStore, { asks }: Selection): OldStore {
  return {
    folders: old.folders,
    instances: old.instances.filter((one) => asks(one.old.folder)),
    unreadable: old.unreadable.filter((one) => asks(one.folder)),
    unread: old.unread.filter((one) => asks(one.instance ?? one.path)),
  }
}

/** What a note says of a flag's value that a run with another `--only` would use. */
export const notAsked = (flag: 'skip' | 'custom-validate', value: string): string =>
  `not used: --${flag} '${value}' is about an instance that --only does not ask for`

/** A flag whose values are old instance names refuses one the old store does not have. */
export function requireInstances(
  flag: 'only' | 'custom-validate',
  values: Iterable<string>,
  folders: ReadonlySet<string>,
): void {
  for (const value of values) {
    if (!folders.has(value)) {
      throw new UsageError(`--${flag} names nothing in the old store: '${value}'`)
    }
  }
}
