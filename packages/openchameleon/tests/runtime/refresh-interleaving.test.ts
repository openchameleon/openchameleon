import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { openManagement } from '@/runtime/management.js'
import { doc, startHarness } from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'
import { control, slideshow } from '../helpers/management-kit.js'

// One fixed seed so every run, and every machine, explores the same interleavings.
const FC = { seed: 20261127, numRuns: 600 }
const INTERVAL = 30_000
const INSTANCES = ['alpha', 'beta', 'gamma'] as const

type Op =
  | {
      readonly op: 'write'
      readonly instance: number
      readonly kind: number
      readonly pick: number
    }
  | { readonly op: 'refresh' }
  | { readonly op: 'hold' }
  | { readonly op: 'release' }
  | { readonly op: 'refreshHeld' }
  | { readonly op: 'releaseReads' }
  | { readonly op: 'pastDeadline' }
  | { readonly op: 'refreshOne'; readonly instance: number; readonly slow: boolean }
  | { readonly op: 'otherPut'; readonly instance: number }
  | { readonly op: 'otherRemove'; readonly instance: number }

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('write' as const),
      instance: fc.nat(INSTANCES.length - 1),
      kind: fc.nat(4),
      pick: fc.nat(3),
    }),
  },
  fc.constant({ op: 'refresh' as const }),
  fc.constant({ op: 'hold' as const }),
  fc.constant({ op: 'release' as const }),
  fc.constant({ op: 'refreshHeld' as const }),
  fc.constant({ op: 'releaseReads' as const }),
  fc.constant({ op: 'pastDeadline' as const }),
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant('refreshOne' as const),
      instance: fc.nat(INSTANCES.length - 1),
      slow: fc.boolean(),
    }),
  },
  fc.record({ op: fc.constant('otherPut' as const), instance: fc.nat(INSTANCES.length - 1) }),
  fc.record({ op: fc.constant('otherRemove' as const), instance: fc.nat(INSTANCES.length - 1) }),
)

/** A listing that can be held: while held, a listing answers from the store as it was when asked. */
function gatedListing(h: Harness): { hold: () => void; release: () => void } {
  const realList = h.adapter.list.bind(h.adapter)
  let held = false
  let waiting: (() => void)[] = []
  h.adapter.list = async (prefix) => {
    const answer = await realList(prefix)
    if (held) await new Promise<void>((resolve) => waiting.push(resolve))
    return answer
  }
  return {
    hold: () => {
      held = true
    },
    release: () => {
      held = false
      const now = waiting
      waiting = []
      for (const resolve of now) resolve()
    },
  }
}

/**
 * A gate on the document reads. While armed, a read returns the document it found and is then
 * held, so a write this process makes can land after the pass has read the old document.
 */
function gatedReads(h: Harness): {
  arm: () => void
  disarm: () => void
  release: () => void
} {
  const realRead = h.adapter.read.bind(h.adapter)
  let armed = false
  let waiting: (() => void)[] = []
  h.adapter.read = async (key, options) => {
    const result = await realRead(key, options)
    if (armed) await new Promise<void>((resolve) => waiting.push(resolve))
    return result
  }
  return {
    arm: () => {
      armed = true
    },
    disarm: () => {
      armed = false
    },
    release: () => {
      const now = waiting
      waiting = []
      for (const resolve of now) resolve()
    },
  }
}

/** What the store holds for an instance, read through a handle that has no memory of its own. */
async function inStore(h: Harness, name: string): Promise<string> {
  const handle = await openManagement(name, { storage: h.adapter }, { clock: h.clock })
  return JSON.stringify(handle.getAllExperiments())
}

// This property proves what is served, not the refresh info: the lists `changed` and `removed`
// that the `refresh` event carries are covered by two unit tests in management-memory.test.ts: 'changed
// leaves out an instance another process changed and this process then wrote' and 'removed leaves
// out an instance another process deleted and this process then wrote'.
describe('a refresh, refreshInstance and the writes this process makes, in any interleaving', () => {
  // A fixed-seed property of 600 runs takes about 0.6 s on a quiet machine, several times that under
  // load: it carries an explicit timeout, so a loaded CI runner does not fail it on time alone.
  it('the runtime never serves an instance older than its own last write or refreshInstance, and ends serving exactly what the store holds', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 16 }), async (ops) => {
        // A document no step touches, so that another process's removals never empty the store.
        const h = await startHarness(async (a) => a.put('untouched', doc()))
        const gate = gatedListing(h)
        const reads = gatedReads(h)
        const handles = INSTANCES.map((name) => h.runtime.manage(name))
        const made: string[][] = INSTANCES.map(() => [])
        const written = new Set<number>()
        // An instance is checked mid-run only while this process's write is the latest change to
        // it; another process's put or remove makes the store newer until a refresh catches up.
        const own = new Set<number>()
        const gone = new Set<number>()
        let counter = 0
        const waiting: Promise<unknown>[] = []

        const settle = async (): Promise<void> => {
          for (let i = 0; i < 3; i++) await h.clock.advance(0)
        }
        const check = async (): Promise<void> => {
          for (const i of own) {
            const name = INSTANCES[i] as string
            expect(JSON.stringify(handles[i]?.getAllExperiments()), `served '${name}'`).toBe(
              await inStore(h, name),
            )
          }
        }

        for (const step of ops) {
          if (step.op === 'hold') gate.hold()
          else if (step.op === 'release') gate.release()
          else if (step.op === 'releaseReads') reads.release()
          else if (step.op === 'refresh') await h.clock.advance(INTERVAL + 1000)
          else if (step.op === 'refreshHeld') {
            reads.arm()
            await h.clock.advance(INTERVAL + 1000)
            await settle()
            reads.disarm()
          } else if (step.op === 'pastDeadline') await h.clock.advance(3 * INTERVAL)
          else if (step.op === 'refreshOne') {
            const name = INSTANCES[step.instance] as string
            // It may have to wait for a held read, and is rejected when that one passes the deadline.
            let fresh = false
            const refresh = async (): Promise<void> => {
              try {
                await h.chameleon.refreshInstance(name)
                fresh = true
              } catch {
                // What is served is checked all the same.
              }
            }
            if (step.slow) reads.arm()
            waiting.push(refresh())
            await settle()
            reads.disarm()
            // Answered within this step, so it brought what the store holds now.
            if (fresh && !gone.has(step.instance)) own.add(step.instance)
          } else if (step.op === 'otherPut') {
            await h.adapter.put(INSTANCES[step.instance] as string, doc({ name: `x${++counter}` }))
            own.delete(step.instance)
            gone.delete(step.instance) // the listing re-adds a removed instance
          } else if (step.op === 'otherRemove') {
            h.adapter.remove(INSTANCES[step.instance] as string)
            own.delete(step.instance)
            gone.add(step.instance)
          } else {
            const handle = handles[step.instance]
            const names = made[step.instance] as string[]
            const target = names[step.pick % Math.max(names.length, 1)]
            const ref = { name: target ?? 'none' }
            try {
              if (step.kind === 0 || target === undefined) {
                const name = `e${++counter}`
                await handle?.createExperiment({ name }, control, [slideshow], [50, 50])
                names.push(name)
              } else if (step.kind === 1) await handle?.activateExperiment(ref)
              else if (step.kind === 2) await handle?.deactivateExperiment(ref)
              else if (step.kind === 3)
                await handle?.updateExperiment(ref, { label: `l${++counter}` })
              else await handle?.deleteExperiment(ref)
              // The kit's `remove` hides a key from the store view until `put` restores it, so a
              // write to a removed instance cannot be compared with the store.
              if (!gone.has(step.instance)) own.add(step.instance)
            } catch {
              // A call the lifecycle refuses (a second live experiment, say) writes nothing.
            }
            written.add(step.instance)
          }
          await settle()
          await check()
        }

        gate.release()
        reads.release()
        await settle()
        await Promise.all(waiting)
        await check()
        await h.clock.advance(INTERVAL + 1000)
        await settle()
        // With every gate open and a full refresh done, the process serves what the store holds.
        for (const i of written) {
          if (gone.has(i)) continue
          const name = INSTANCES[i] as string
          expect(JSON.stringify(handles[i]?.getAllExperiments()), `served '${name}'`).toBe(
            await inStore(h, name),
          )
        }
        const served = h.chameleon.getAllInstances().filter((name) => name !== 'untouched')
        const stored = []
        for (const name of INSTANCES) {
          if (JSON.parse(await inStore(h, name)).length > 0 || written.has(INSTANCES.indexOf(name)))
            stored.push(name)
        }
        for (const name of served) expect(stored).toContain(name)
      }),
      {
        ...FC,
        // Short runs the generator rarely reaches: another process removes an instance and a
        // refresh must stop serving it; the same after this process wrote it; and a removal that
        // a refresh sees before the listing re-adds it.
        examples: [
          [
            [
              { op: 'otherPut', instance: 0 },
              { op: 'refresh' },
              { op: 'otherRemove', instance: 0 },
            ],
          ],
          [
            [
              { op: 'write', instance: 0, kind: 0, pick: 0 },
              { op: 'otherRemove', instance: 0 },
              { op: 'refresh' },
            ],
          ],
          [
            [
              { op: 'otherPut', instance: 1 },
              { op: 'refresh' },
              { op: 'otherRemove', instance: 1 },
              { op: 'refresh' },
            ],
          ],
        ],
      },
    )
  }, 30_000)
})
