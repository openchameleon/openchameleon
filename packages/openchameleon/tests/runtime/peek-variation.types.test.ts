import { describe, expect, expectTypeOf, it } from 'vitest'
import type {
  Chameleon,
  ExposureEvent,
  GetVariationOptions,
  Instance,
  PeekedVariation,
  Variation,
} from '@/runtime/types.js'
import { startHarness } from '../helpers/runtime-kit.js'

describe('peekVariation types', () => {
  it('types the view from the default, and keeps the result read-only', async () => {
    const h = await startHarness()
    const chameleon: Chameleon = h.runtime
    const paywall = chameleon.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })

    const peeked = paywall.peekVariation('user-1', { locale: 'es-MX' })
    expectTypeOf(peeked).toEqualTypeOf<PeekedVariation<{ layout: string; trialDays: number }>>()
    expectTypeOf(peeked.view).toEqualTypeOf<Variation<{ layout: string; trialDays: number }>>()
    expectTypeOf(peeked.view.data.layout).toEqualTypeOf<string>()
    expectTypeOf(peeked.exposure).toEqualTypeOf<ExposureEvent | null>()
    expectTypeOf(peeked.record).toEqualTypeOf<() => void>()
    expectTypeOf<Instance<{ a: 1 }>['peekVariation']>().parameters.toEqualTypeOf<
      [id: string | number, options?: GetVariationOptions | undefined]
    >()

    // Compiled by tsc, never run.
    const wrong = (): void => {
      // @ts-expect-error the id is required
      paywall.peekVariation()
      // @ts-expect-error no other options
      paywall.peekVariation('u', { extra: true })
      // @ts-expect-error data is read-only
      peeked.view.data.layout = 'x'
      // @ts-expect-error the result is read-only
      peeked.exposure = null
    }
    expect(typeof wrong).toBe('function')
  })
})
