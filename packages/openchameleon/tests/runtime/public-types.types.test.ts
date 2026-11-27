import { describe, expectTypeOf, it } from 'vitest'
import type {
  Chameleon,
  CreateOptions,
  ExposureEvent,
  GetVariationOptions,
  Instance,
  Variation,
} from '@/index.js'
import type * as internal from '@/runtime/types.js'

describe('the main entry exports the public types by name', () => {
  it('exports Variation, the same type getVariation returns', () => {
    expectTypeOf<Variation<{ a: 1 }>>().toEqualTypeOf<internal.Variation<{ a: 1 }>>()
    expectTypeOf<Instance<{ a: 1 }>['getVariation']>().returns.toEqualTypeOf<Variation<{ a: 1 }>>()
  })

  it('exports GetVariationOptions, the same type getVariation takes', () => {
    expectTypeOf<GetVariationOptions>().toEqualTypeOf<internal.GetVariationOptions>()
    expectTypeOf<Instance<{ a: 1 }>['getVariation']>()
      .parameter(1)
      .toEqualTypeOf<GetVariationOptions | undefined>()
  })

  it('exports ExposureEvent, the same type onExposure receives', () => {
    expectTypeOf<ExposureEvent>().toEqualTypeOf<internal.ExposureEvent>()
    expectTypeOf<NonNullable<CreateOptions['onExposure']>>()
      .parameter(0)
      .toEqualTypeOf<ExposureEvent>()
  })

  it('keeps the other entry types reachable', () => {
    expectTypeOf<Chameleon['getInstance']>().toBeFunction()
  })
})
