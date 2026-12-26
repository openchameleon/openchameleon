import { describe, expect, it } from 'vitest'
import { activateExperiment, createExperiment, EMPTY_DOCUMENT } from '@/core/lifecycle.js'
import type { ExposureEvent } from '@/runtime/types.js'
import { arm, startHarness } from '../helpers/runtime-kit.js'

const defaults = { layout: 'classic' }
const at = '2026-01-01T00:00:00.000Z'
const overlay = { es: { layout: 'clásico' } }
const stored = activateExperiment(
  createExperiment(
    EMPTY_DOCUMENT,
    {
      name: 'exp-one',
      seed: 17,
      control: arm('control', defaults, overlay),
      variations: [arm('slideshow', { layout: 'slideshow' }, overlay)],
      splits: [50, 50],
    },
    { at },
  ),
  'exp-one',
  { at },
)

async function start() {
  const events: ExposureEvent[] = []
  const h = await startHarness((a) => a.put('paywall', stored), {
    onExposure: (event) => void events.push(event),
  })
  return { events, paywall: h.runtime.getInstance('paywall', { default: defaults }) }
}

describe('results built with the snapshot', () => {
  it('serves one frozen object per arm and language, over the payloads held once', async () => {
    const { paywall } = await start()
    // Under seed 17, `alice` is in the second arm and `dave` in the control.
    const first = paywall.getVariation('alice')
    expect(paywall.getVariation('erin')).toBe(first)
    expect(paywall.getVariation('dave')).not.toBe(first)
    const spanish = paywall.getVariation('alice', { locale: 'es-MX' })
    expect(paywall.getVariation('erin', { locale: 'es' })).toBe(spanish)
    expect(spanish).not.toBe(first)
    expect(Object.isFrozen(first) && Object.isFrozen(spanish)).toBe(true)
    const held = paywall.view().active?.variations[0]
    expect(first.data).toBe(held?.data)
    expect(spanish.data).toBe(held?.locales.get('es'))
  })

  it('returns the object served with no locale when the overlay changes nothing', async () => {
    const unchanged = { es: {} }
    const same = activateExperiment(
      createExperiment(
        EMPTY_DOCUMENT,
        {
          name: 'exp-one',
          seed: 17,
          control: arm('control', defaults, unchanged),
          variations: [arm('slideshow', { layout: 'slideshow' }, unchanged)],
          splits: [50, 50],
        },
        { at },
      ),
      'exp-one',
      { at },
    )
    const h = await startHarness((a) => a.put('paywall', same))
    const paywall = h.runtime.getInstance('paywall', { default: defaults })
    expect(paywall.getVariation('alice', { locale: 'es' })).toBe(paywall.getVariation('alice'))
  })

  it('records an exposure per call, each with the key of its own id', async () => {
    const { events, paywall } = await start()
    const ids = ['alice', 'a "quoted" id', 'back\\slash', 'é🦎', 'line\u2028end', 'tab\t']
    for (const id of ids) paywall.getVariation(id)
    expect(events.map((event) => event.exposureKey)).toEqual(
      events.map((event, i) =>
        JSON.stringify(['paywall', 'exp-one', event.variation, ids[i] as string]),
      ),
    )
    expect(events).toHaveLength(ids.length)
  })
})
