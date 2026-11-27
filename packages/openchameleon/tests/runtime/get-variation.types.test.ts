import { describe, expect, expectTypeOf, it } from 'vitest'
import type {
  Chameleon,
  DeepReadonly,
  GetVariationOptions,
  Instance,
  Variation,
} from '@/runtime/types.js'
import { startHarness } from '../helpers/runtime-kit.js'

describe('getVariation types', () => {
  it('types data from the default, and rejects wrong calls at compile time', async () => {
    const h = await startHarness()
    // Through the public interface, so every guard below checks the public signature.
    const chameleon: Chameleon = h.runtime
    const paywall = chameleon.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7, tags: ['a'] },
    })

    const v = paywall.getVariation('user-1', { locale: 'es-MX' })
    expectTypeOf(v.data.layout).toEqualTypeOf<string>()
    expectTypeOf(v.data.trialDays).toEqualTypeOf<number>()
    expectTypeOf(v.data.tags).toEqualTypeOf<readonly string[]>()
    expectTypeOf(v.variation).toEqualTypeOf<string | null>()
    expectTypeOf(v.experiment).toEqualTypeOf<string | null>()
    expectTypeOf(v.forced).toEqualTypeOf<true | undefined>()
    expectTypeOf(v).toEqualTypeOf<
      Variation<{ layout: string; trialDays: number; tags: string[] }>
    >()
    expectTypeOf(paywall.getVariation(7).data).toEqualTypeOf<
      DeepReadonly<{ layout: string; trialDays: number; tags: string[] }>
    >()
    expectTypeOf(paywall.getVariation('u', { locale: null })).toEqualTypeOf(v)
    expectTypeOf<GetVariationOptions['force']>().toEqualTypeOf<
      { readonly experiment: string; readonly variation: string } | undefined
    >()
    expectTypeOf<Instance<{ a: 1 }>['getVariation']>().returns.toEqualTypeOf<Variation<{ a: 1 }>>()

    expectTypeOf<Instance<{ a: 1 }>['getVariation']>().parameters.toEqualTypeOf<
      [id: string | number, options?: GetVariationOptions | undefined]
    >()
    expectTypeOf(paywall).toEqualTypeOf<
      Instance<{ layout: string; trialDays: number; tags: string[] }>
    >()

    // Compiled by tsc, never run.
    const wrong = (): void => {
      // @ts-expect-error force needs a variation
      paywall.getVariation('u', { force: { experiment: 'x' } })
      // @ts-expect-error force needs an experiment
      paywall.getVariation('u', { force: { variation: 'x' } })
      // @ts-expect-error a locale is a string or null
      paywall.getVariation('u', { locale: 5 })
      // @ts-expect-error a locale is a string or null, not undefined-as-object
      paywall.getVariation('u', { locale: {} })
      // @ts-expect-error no other options
      paywall.getVariation('u', { extra: true })
      // @ts-expect-error the id is required
      paywall.getVariation()
      // @ts-expect-error the id is a string or a number
      paywall.getVariation({})
      // @ts-expect-error data is not another shape
      const other: { layout: number } = v.data
      // @ts-expect-error data is read-only
      v.data.layout = 'x'
      // @ts-expect-error nested data is read-only too
      v.data.tags.push('b')
      // @ts-expect-error the result is not nullable to a string
      const text: string = v.variation
      void other
      void text
    }
    expect(typeof wrong).toBe('function')
  })
})
