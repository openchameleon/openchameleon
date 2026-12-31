import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ExposureEvent } from '@/runtime/types.js'
import { control, DEFAULT, HANDLE_KINDS, slideshow, storedText } from '../helpers/management-kit.js'
import { bytesOf, startHarness } from '../helpers/runtime-kit.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const create = { name: 'paywall-2026', notes: { goal: 'more trials', owner: 'growth' } }

describe.each(HANDLE_KINDS)('notes through $label', ({ make }) => {
  it('are stored, returned by every read, replaced and removed', async () => {
    const h = await startHarness()
    const admin = await make(h)
    const made = await admin.createExperiment(create, control, [slideshow], [50, 50])
    expect(made.notes).toEqual(create.notes)
    expect((await admin.readExperiments()).experiments[0]?.notes).toEqual(create.notes)
    expect(admin.getAllExperiments()[0]?.notes).toEqual(create.notes)

    const changed = await admin.updateExperiment(
      { name: 'paywall-2026' },
      { notes: { link: 'https://example.com' } },
      { operator: 'alice' },
    )
    expect(changed.notes).toEqual({ link: 'https://example.com' })
    expect(changed.revision).toBe(1)
    expect(changed.history.at(-1)).toMatchObject({ change: 'notes', operator: 'alice' })

    const removed = await admin.updateExperiment({ name: 'paywall-2026' }, { notes: {} })
    expect('notes' in removed).toBe(false)
    expect(await storedText(h.adapter)).not.toContain('"notes":{')
  })

  it('write nothing when they are what is stored', async () => {
    const h = await startHarness()
    const admin = await make(h)
    await admin.createExperiment(create, control, [slideshow], [50, 50])
    const before = await storedText(h.adapter)
    await admin.updateExperiment(
      { name: 'paywall-2026' },
      { notes: { owner: 'growth', goal: 'more trials' } },
    )
    expect(await storedText(h.adapter)).toBe(before)
  })
})

/** In the key and the value of the notes, and nowhere else. */
const MARKER = 'zzmarkerzz'
const marked = { [`${MARKER}key`]: `${MARKER} value` }

const BAD_NOTES: readonly unknown[] = [
  { [`Bad ${MARKER}`]: 'x' },
  { goal: `${MARKER}\u0000` },
  { goal: MARKER.repeat(101) },
  { [`${MARKER}key`]: { [MARKER]: undefined } },
  { [`${MARKER}key`]: { constructor: MARKER } },
  MARKER,
]

describe('notes never reach what a server hands out', () => {
  it('while serving, failing and refusing', async () => {
    const h0 = await startHarness()
    const admin0 = h0.runtime.manage('paywall')
    await admin0.createExperiment({ name: 'live', notes: marked }, control, [slideshow], [50, 50])
    await admin0.activateExperiment({ name: 'live' })
    const good = bytesOf(await storedText(h0.adapter))
    // The same notes in a document a server refuses: a value that is too long.
    const bad = bytesOf(
      new TextDecoder().decode(good).replace(`${MARKER} value`, MARKER.repeat(200)),
    )

    const exposures: ExposureEvent[] = []
    const h = await startHarness((adapter) => adapter.put('paywall', good), {
      onExposure: (event) => exposures.push(event),
    })
    const handedOut: unknown[] = [exposures]
    const refusal = async (call: Promise<unknown>): Promise<void> => {
      const error = await call.then(
        () => undefined,
        (caught: unknown) => caught as Error,
      )
      expect(error).toBeInstanceOf(Error)
      handedOut.push(String(error), (error as Error).stack, String((error as Error).cause))
    }

    // Serving, with a default the stored payloads fail and with one they pass.
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    for (let i = 0; i < 20; i++) handedOut.push(paywall.getVariation(`user-${i}`))
    handedOut.push(
      paywall.getVariation('u', { force: { experiment: 'live', variation: 'control' } }),
    )
    const failing = await startHarness((adapter) => adapter.put('paywall', good))
    handedOut.push(failing.runtime.getInstance('paywall', { default: { a: 1 } }).getVariation('u'))
    handedOut.push(h.runtime.status(), await h.runtime.refreshInstance('paywall'))

    // Refusing: bad notes and refused changes.
    const admin = h.runtime.manage('paywall')
    for (const notes of BAD_NOTES) {
      await refusal(admin.updateExperiment({ name: 'live' }, { notes: notes as never }))
    }
    await refusal(admin.activateExperiment({ name: 'live' }))
    await refusal(admin.deleteExperiment({ name: 'live' }))

    // Failing: the stored document turns bad.
    await h.adapter.put('paywall', bad)
    await refusal(h.runtime.refreshInstance('paywall'))
    await h.clock.advance(60_000)
    await refusal(startHarness((adapter) => adapter.put('paywall', bad)))

    for (const harness of [h, failing]) {
      handedOut.push(
        harness.logs,
        harness.errors,
        harness.changes,
        harness.refreshes,
        harness.ready,
      )
    }
    expect(exposures.length).toBeGreaterThan(0)
    expect(failing.lines('INVALID_PAYLOAD').length).toBeGreaterThan(0)
    expect(h.lines('DOCUMENT_REFUSED').length).toBeGreaterThan(0)
    expect(JSON.stringify(handedOut)).not.toContain(MARKER)
  })
})
