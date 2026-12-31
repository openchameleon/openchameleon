import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { RATE_LIMIT_WINDOW_MS } from '@/runtime/reporter.js'
import type { ExposureEvent, GetVariationOptions, Instance } from '@/runtime/types.js'
import { arm, backgroundHarness, doc, startHarness } from '../helpers/runtime-kit.js'

const NAME = 'paywall-2026'
const classic = { layout: 'classic', trialDays: 7 }
const slideshow = { layout: 'slideshow', trialDays: 7 }
const live = doc({
  state: 'live',
  control: arm('control', classic, { es: { layout: 'clasico' }, 'es-MX': { trialDays: 8 } }),
  variations: [
    arm('slideshow', slideshow, { es: { layout: 'diapositivas' }, 'es-MX': { trialDays: 9 } }),
  ],
})
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
const force = { experiment: NAME, variation: 'slideshow' } as const

type Options = Parameters<typeof startHarness>[1]

async function start(document = live, options: Options = {}) {
  const events: ExposureEvent[] = []
  const h = await startHarness((a) => a.put('paywall', document), {
    onExposure: (event: ExposureEvent) => void events.push(event),
    ...options,
  })
  const paywall = h.runtime.getInstance('paywall', { default: classic })
  return { h, events, paywall }
}

const timeless = ({ timestamp: _, ...rest }: ExposureEvent) => rest

describe('peekVariation: the view is what getVariation returns', () => {
  it('has the same view and records the event getVariation would, for any id, locale and force', async () => {
    const { events, paywall } = await start()
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.integer(), fc.uuid()),
        fc.constantFrom(undefined, null, 'es', 'es-MX', 'es_AR', 'fr', 'not a tag!'),
        fc.constantFrom(undefined, force, { experiment: NAME, variation: 'control' }),
        (id, locale, forced) => {
          const options: GetVariationOptions = {
            ...(locale === undefined ? {} : { locale }),
            ...(forced === undefined ? {} : { force: forced }),
          }
          events.length = 0
          const served = paywall.getVariation(id, options)
          const [sent] = events.splice(0)
          const peeked = paywall.peekVariation(id, options)
          expect(events).toHaveLength(0)
          expect(peeked.view).toEqual(served)
          if (served.experiment !== null && forced === undefined) expect(peeked.view).toBe(served)
          peeked.record()
          expect(events.map(timeless)).toEqual(sent === undefined ? [] : [timeless(sent)])
          expect(peeked.exposure === null).toBe(sent === undefined)
        },
      ),
      { numRuns: 300 },
    )
  })

  it('throws FORCE_UNRESOLVED as getVariation does', async () => {
    const { events, paywall } = await start()
    expect(() =>
      paywall.peekVariation('u1', { force: { experiment: 'none', variation: 'control' } }),
    ).toThrow(expect.objectContaining({ code: 'FORCE_UNRESOLVED' }))
    expect(events).toHaveLength(0)
  })

  it('logs INVALID_ID as getVariation does', async () => {
    const { h, paywall } = await start()
    const peeked = paywall.peekVariation('')
    await settle()
    expect(peeked.view).toEqual({ data: classic, variation: null, experiment: null })
    expect(peeked.exposure).toBeNull()
    expect(h.lines('INVALID_ID')).toHaveLength(1)
  })

  it('logs NOT_READY as getVariation does, before everything is loaded', async () => {
    const h = await backgroundHarness(async (a) => {
      a.listFault = 'unreachable'
    })
    const peeked = h.runtime.getInstance('paywall', { default: classic }).peekVariation('user-1')
    await settle()
    expect(peeked.exposure).toBeNull()
    expect(h.lines('NOT_READY')).toHaveLength(1)
    await h.runtime.close()
  })
})

describe('peekVariation: the exposure', () => {
  it('is frozen plain data with the time of the peek, and records nothing by itself', async () => {
    const { h, events, paywall } = await start()
    const at = new Date(h.clock.now()).toISOString()
    const { exposure } = paywall.peekVariation('user-1')
    expect(events).toHaveLength(0)
    expect(Object.isFrozen(exposure)).toBe(true)
    expect(exposure?.timestamp).toBe(at)
    expect(JSON.parse(JSON.stringify(exposure))).toEqual(exposure)
  })

  it('is there without an onExposure, and record does nothing', async () => {
    const { paywall } = await start(live, { onExposure: undefined })
    const { exposure, record } = paywall.peekVariation('user-1')
    expect(exposure).toMatchObject({ experiment: NAME, unitId: 'user-1' })
    expect(record).not.toThrow()
  })

  it('is null for the default, a forced view and an invalid id', async () => {
    const { events, paywall } = await start()
    const none = await start(doc({ state: 'draft' }))
    for (const peeked of [
      none.paywall.peekVariation('user-1'),
      paywall.peekVariation('user-1', { force }),
      paywall.peekVariation(''),
    ]) {
      expect(peeked.exposure).toBeNull()
      peeked.record()
    }
    expect(events).toHaveLength(0)
    expect(none.events).toHaveLength(0)
  })

  it('comes in a new frozen object for each call', async () => {
    const { paywall } = await start()
    const first = paywall.peekVariation('user-1')
    const second = paywall.peekVariation('user-1')
    expect(first).not.toBe(second)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(paywall.peekVariation(''))).toBe(true)
  })
})

describe('peekVariation: record', () => {
  it('sends the peeked event with the time of the recording, in an object that can be added to', async () => {
    const { h, events, paywall } = await start()
    const { exposure, record } = paywall.peekVariation('user-1')
    await h.clock.advance(5_000)
    record()
    expect(events).toEqual([{ ...exposure, timestamp: new Date(h.clock.now()).toISOString() }])
    expect(events[0]?.timestamp).not.toBe(exposure?.timestamp)
    expect(Object.isFrozen(events[0])).toBe(false)
  })

  it('records at most once for each peek, also when onExposure calls it again', async () => {
    let calls = 0
    let record = (): void => undefined
    const { paywall } = await start(live, {
      onExposure: () => {
        calls += 1
        record()
      },
    })
    ;({ record } = paywall.peekVariation('user-1'))
    record()
    record()
    expect(calls).toBe(1)
    paywall.peekVariation('user-1').record()
    expect(calls).toBe(2)
  })

  it('records each of two peeks held at the same time', async () => {
    const { events, paywall } = await start()
    const first = paywall.peekVariation('user-1')
    const second = paywall.peekVariation('user-2')
    first.record()
    second.record()
    expect(events.map((event) => event.unitId)).toEqual(['user-1', 'user-2'])
  })

  it.each([
    [
      'a throw',
      () => {
        throw new TypeError('user-1')
      },
    ],
    ['a rejection', () => Promise.reject(new TypeError('user-1'))],
  ])('never throws, logs ON_EXPOSURE_FAILED and does not try again, for %s', async (_, failure) => {
    const onExposure = vi.fn(failure)
    const { h, paywall } = await start(live, { onExposure })
    const { record } = paywall.peekVariation('user-1')
    expect(record).not.toThrow()
    await settle()
    // Past the log's rate limit, so that a second failure would show.
    await h.clock.advance(RATE_LIMIT_WINDOW_MS + 1)
    record()
    await settle()
    expect(onExposure).toHaveBeenCalledTimes(1)
    expect(h.lines('ON_EXPOSURE_FAILED').map((line) => line.fields)).toEqual([
      { code: 'ON_EXPOSURE_FAILED', instance: 'paywall', errorName: 'TypeError' },
    ])
  })

  it('still calls onExposure after close()', async () => {
    const { h, events, paywall } = await start()
    const { record } = paywall.peekVariation('user-1')
    await h.runtime.close()
    record()
    expect(events).toHaveLength(1)
  })

  it('gives no exposure, and logs ON_EXPOSURE_FAILED, when no timestamp can be made', async () => {
    const { h, events, paywall } = await start()
    h.clock.now = () => Number.NaN
    const peeked = paywall.peekVariation('user-1')
    expect(peeked.view.experiment).toBe(NAME)
    expect(peeked.exposure).toBeNull()
    peeked.record()
    await settle()
    expect(events).toHaveLength(0)
    expect(h.lines('ON_EXPOSURE_FAILED')).toHaveLength(1)
  })

  const changes: [string, (paywall: Instance<typeof classic>) => Promise<unknown>][] = [
    ['stopped', (p) => p.deactivateExperiment({ name: NAME })],
    [
      'revised',
      (p) =>
        p.updateExperiment(
          { name: NAME },
          {
            control: {
              name: 'control',
              data: { layout: 'new', trialDays: 1 },
              locales: { es: { layout: 'nuevo' }, 'es-MX': { trialDays: 2 } },
            },
          },
        ),
    ],
    [
      'swapped',
      async (p) => {
        await p.createExperiment(
          { name: 'next' },
          { name: 'control', data: classic },
          [{ name: 'other', data: slideshow }],
          [50, 50],
        )
        await p.swapExperiment({ name: NAME }, { name: 'next' })
      },
    ],
    [
      'archived',
      async (p) => {
        await p.deactivateExperiment({ name: NAME })
        await p.archiveExperiment({ name: NAME })
      },
    ],
  ]

  it.each(changes)('records what was served, after the experiment was %s', async (_, change) => {
    const { events, paywall } = await start()
    const before = paywall.peekVariation('user-1')
    await change(paywall)
    before.record()
    expect(events.map(timeless)).toEqual([timeless(before.exposure as ExposureEvent)])
    expect(events[0]).toMatchObject({ experiment: NAME, revision: 1 })
    const now = paywall.peekVariation('user-1')
    expect(now.exposure?.configVersion).not.toBe(before.exposure?.configVersion)
  })
})
