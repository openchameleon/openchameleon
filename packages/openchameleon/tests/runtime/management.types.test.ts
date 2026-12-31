import { describe, expectTypeOf, it } from 'vitest'
import type {
  ArmInput,
  Chameleon,
  Experiment,
  Instance,
  JsonValue,
  ManageOptions,
  ManagementHandle,
  Swapped,
} from '@/index.js'
import { OpenChameleon } from '@/index.js'

type JsonValueOf = Parameters<ManagementHandle['createExperiment']>[1]['data']
type Paywall = { layout: string; trialDays: number }

describe('the management calls are typed', () => {
  it('an instance has every management call, with its payloads typed from the default', () => {
    expectTypeOf<Instance<Paywall>>().toExtend<ManagementHandle<Paywall>>()
    expectTypeOf<Instance<Paywall>['createExperiment']>()
      .parameter(1)
      .toEqualTypeOf<ArmInput<Paywall>>()
    expectTypeOf<Instance<Paywall>['activateExperiment']>().returns.resolves.toEqualTypeOf<
      Experiment<Paywall>
    >()
    expectTypeOf<Instance<Paywall>['swapExperiment']>().returns.resolves.toEqualTypeOf<
      Swapped<Paywall>
    >()
  })

  it('the listings are synchronous except the archived one, which is a promise', () => {
    expectTypeOf<
      Instance<Paywall>['getActiveExperiment']
    >().returns.toEqualTypeOf<Experiment<Paywall> | null>()
    expectTypeOf<ManagementHandle['getAllExperiments']>().returns.toEqualTypeOf<
      readonly Experiment<JsonValueOf>[]
    >()
    expectTypeOf<ManagementHandle['getAllArchivedExperiments']>().returns.resolves.toEqualTypeOf<
      readonly Experiment<JsonValueOf>[]
    >()
  })

  it('a management handle has no getVariation and no default', () => {
    expectTypeOf<ManagementHandle>().not.toHaveProperty('getVariation')
    expectTypeOf<ManagementHandle>().not.toHaveProperty('default')
  })

  it('chameleon.manage returns the handle and the static manage returns a promise of one', () => {
    const call = (chameleon: Chameleon, options: ManageOptions): void => {
      expectTypeOf(chameleon.manage('paywall')).toEqualTypeOf<ManagementHandle>()
      expectTypeOf(OpenChameleon.manage('paywall', options)).resolves.toEqualTypeOf<
        ManagementHandle<JsonValueOf>
      >()
      // @ts-expect-error the static manage needs a storage
      void OpenChameleon.manage('paywall', {})
    }
    expectTypeOf(call).toBeFunction()
  })

  it('a management handle is typed by the default or the validate it is given', () => {
    const call = (
      chameleon: Chameleon,
      storage: ManageOptions['storage'],
      isPaywall: (payload: unknown) => payload is Paywall,
    ): void => {
      const paywall = { layout: 'classic', trialDays: 7 }
      expectTypeOf(chameleon.manage('paywall', { default: paywall })).toEqualTypeOf<
        ManagementHandle<Paywall>
      >()
      expectTypeOf(chameleon.manage('paywall', { validate: isPaywall })).toEqualTypeOf<
        ManagementHandle<Paywall>
      >()
      expectTypeOf(
        OpenChameleon.manage('paywall', { storage, default: paywall }),
      ).resolves.toEqualTypeOf<ManagementHandle<Paywall>>()
      expectTypeOf(
        OpenChameleon.manage('paywall', { storage, validate: isPaywall }),
      ).resolves.toEqualTypeOf<ManagementHandle<Paywall>>()
      const admin = chameleon.manage('paywall', { default: paywall })
      const wrong = { name: 'control', data: { layout: 1 } }
      // @ts-expect-error a payload of the wrong type for the handle's default
      void admin.createExperiment({ name: 'x' }, wrong, [], [100])
    }
    expectTypeOf(call).toBeFunction()
  })

  it('JsonValue is exported, so a caller can name what a locale overlay holds', () => {
    expectTypeOf<NonNullable<ArmInput<Paywall>['locales']>[string]>().toExtend<JsonValue>()
    expectTypeOf<{ a: [1, 'b', null] }>().toExtend<JsonValue>()
    expectTypeOf<() => void>().not.toExtend<JsonValue>()
  })

  it('wrong calls do not compile', () => {
    const call = (paywall: Instance<Paywall>): void => {
      const control = { name: 'control', data: { layout: 'a', trialDays: 1 } }
      const wrong = { name: 'control', data: { layout: 1 } }
      // @ts-expect-error a payload of the wrong type for the instance's default
      void paywall.createExperiment({ name: 'x' }, wrong, [], [100])
      // @ts-expect-error the spec comes first, then the control arm
      void paywall.createExperiment(control, { name: 'x' }, [], [100])
      // @ts-expect-error the splits are an array of numbers
      void paywall.createExperiment({ name: 'x' }, control, [], 100)
      // @ts-expect-error a write needs the experiment it acts on
      void paywall.activateExperiment()
      // @ts-expect-error a swap needs both experiments
      void paywall.swapExperiment({ name: 'a' })
      // @ts-expect-error an update needs its changes
      void paywall.updateExperiment({ name: 'a' })
    }
    expectTypeOf(call).toBeFunction()
  })
})
