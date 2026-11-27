import { randomUUID } from 'node:crypto'
import { probeKey, type IStorageAdapter, type StorageFailureKind } from '../storage/adapter-kit.js'

/** Why the stale-write probe failed. */
export type StaleWriteProbeProblem =
  /** The adapter declares `conditionalWrites: false`; nothing was written. */
  | 'conditionalWritesDeclaredOff'
  /** The write with the superseded version succeeded: the store ignores the condition. */
  | 'staleWriteAccepted'
  /** A call failed with a kind the probe could not continue past; see `failure`. */
  | 'adapterFailed'
  /** A call answered something the interface does not allow, or the versions did not behave. */
  | 'unexpectedResult'

/** What {@link probeStaleWrite} answers. It never throws for an adapter that fails the probe. */
export type StaleWriteProbeResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly problem: StaleWriteProbeProblem
      /** A sentence saying what was expected and what the adapter did. */
      readonly reason: string
      /** The adapter's own failure kind, when a call failed with one. */
      readonly failure?: StorageFailureKind
    }

const PROBE_MAX_BYTES = 4096
/** How many times the probe starts over when another probe moves the object under it. */
const MAX_ATTEMPTS = 3

function fail(
  problem: StaleWriteProbeProblem,
  reason: string,
  failure?: StorageFailureKind,
): StaleWriteProbeResult {
  return failure === undefined
    ? { ok: false, problem, reason }
    : { ok: false, problem, reason, failure }
}

/**
 * Prove that a store enforces conditional writes: write the probe object with its current version
 * (must succeed and give a new version), then write again with the version that was just
 * superseded (must be refused as `conflict`).
 *
 * It writes only the probe key (`.openchameleon-init`, relative to the adapter's root), never an
 * instance document, so a store that ignores the condition cannot lose live configuration to it.
 * The probe object stays at the adapter's root (under its prefix, for an adapter that has one).
 * When the write with the version just read is refused as `conflict` (another probe moved the
 * object), it reads again and retries, up to three attempts. An adapter that declares
 * `conditionalWrites: false` is reported without any write.
 */
export async function probeStaleWrite(adapter: IStorageAdapter): Promise<StaleWriteProbeResult> {
  const key = probeKey()
  const encoder = new TextEncoder()
  try {
    if (!adapter.capabilities.conditionalWrites) {
      return fail(
        'conditionalWritesDeclaredOff',
        'the adapter declares conditionalWrites: false, so management writes through it would be refused',
      )
    }
    // Another probe running at the same time can move the object between our read and our write;
    // a refused write with the version just read is then retried from a fresh read.
    for (let attempt = 1; ; attempt += 1) {
      let current = await adapter.read(key, { maxBytes: PROBE_MAX_BYTES })
      if (!current.ok && current.kind === 'notFound') {
        const created = await adapter.write(
          key,
          encoder.encode(`openchameleon probe ${randomUUID()}`),
        )
        // A concurrent probe may have created it first: read what is there instead.
        if (!created.ok && created.kind !== 'conflict') {
          return fail(
            'adapterFailed',
            `creating the probe object failed with ${created.kind}`,
            created.kind,
          )
        }
        current = await adapter.read(key, { maxBytes: PROBE_MAX_BYTES })
      }
      if (!current.ok) {
        return fail(
          'adapterFailed',
          `reading the probe object failed with ${current.kind}`,
          current.kind,
        )
      }
      const stale = current.version

      const second = await adapter.write(
        key,
        encoder.encode(`openchameleon probe ${randomUUID()}`),
        stale,
      )
      if (!second.ok && second.kind === 'conflict' && attempt < MAX_ATTEMPTS) continue
      if (!second.ok) {
        return fail(
          second.kind === 'conflict' ? 'unexpectedResult' : 'adapterFailed',
          second.kind === 'conflict'
            ? "a write with the probe object's current version was refused as conflict"
            : `a write with the probe object's current version failed with ${second.kind}`,
          second.kind,
        )
      }
      if (second.version === stale) {
        return fail(
          'unexpectedResult',
          'a write with changed bytes returned the same version it was given',
        )
      }

      const third = await adapter.write(
        key,
        encoder.encode(`openchameleon probe ${randomUUID()}`),
        stale,
      )
      if (third.ok) {
        return fail(
          'staleWriteAccepted',
          'a write with a superseded version succeeded; the store ignores the condition, so concurrent management writes would silently overwrite each other',
        )
      }
      if (third.kind !== 'conflict') {
        return fail(
          'adapterFailed',
          `a write with a superseded version failed with ${third.kind}, expected conflict`,
          third.kind,
        )
      }
      return { ok: true }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'a non-Error value'
    return fail(
      'adapterFailed',
      `the adapter threw instead of returning a result: ${message}`,
      'failed',
    )
  }
}
