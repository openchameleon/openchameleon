import { describe, expect, it } from 'vitest'
import { assign } from '@/core/assign.js'
import type { StoredArm, StoredDocument } from '@/core/document.js'
import type { ValidationError } from '@/core/errors.js'
import {
  activateExperiment,
  createExperiment,
  deactivateExperiment,
  EMPTY_DOCUMENT,
} from '@/core/lifecycle.js'
import { countsToRanges } from '@/core/splits.js'
import { RATE_LIMIT_WINDOW_MS } from '@/runtime/reporter.js'
import type { ExposureEvent, Instance } from '@/runtime/types.js'
import { arm, startHarness } from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'

const defaults = { layout: 'classic', trialDays: 7 }
const classic = { layout: 'classic', trialDays: 7 }
const slideshow = { layout: 'slideshow', trialDays: 7 }
const SEED = 2903771455
const SEED_B = 17
const SEED_C = 299
const LIVE = 'paywall-2026'
const STOPPED = 'old-test'
const DRAFT = 'next-test'
let tick = 0
const meta = (): { at: string } => ({
  at: new Date(Date.UTC(2026, 0, 1) + ++tick * 1000).toISOString(),
})

interface Spec {
  readonly control?: StoredArm
  readonly variations?: readonly StoredArm[]
  /** Leave out the stopped and the draft experiment. */
  readonly only?: boolean
  /** Leave the live experiment stopped too: nothing is live. */
  readonly noLive?: boolean
}

/** A document with a stopped, a live and a draft experiment on the same payloads. */
function document(spec: Spec = {}): StoredDocument {
  const control = spec.control ?? arm('control', classic)
  const variations = spec.variations ?? [arm('slideshow', slideshow)]
  const input = (name: string, seed: number) => ({
    name,
    seed,
    control,
    variations,
    splits: [50, 50],
  })
  let d: StoredDocument = EMPTY_DOCUMENT
  if (spec.only !== true) {
    d = createExperiment(d, input(STOPPED, SEED_B), meta())
    d = activateExperiment(d, STOPPED, meta())
    d = deactivateExperiment(d, STOPPED, meta())
    d = createExperiment(d, input(DRAFT, SEED_C), meta())
  }
  d = createExperiment(d, input(LIVE, SEED), meta())
  if (spec.noLive !== true) d = activateExperiment(d, LIVE, meta())
  return d
}

async function paywall(spec: Spec = {}, options: Parameters<typeof startHarness>[1] = {}) {
  const h = await startHarness((a) => a.put('paywall', document(spec)), options)
  const instance = h.runtime.getInstance('paywall', { default: defaults })
  return { h, instance }
}

const table = countsToRanges(['control', 'slideshow'], [5000, 5000])
const armOf = (id: string): string | undefined => {
  const result = assign(id, { seed: SEED, algorithmVersion: 2, table })
  return result.kind === 'assigned' ? result.variation : undefined
}
const idIn = (name: string): string => {
  for (let i = 0; i < 1000; i++) if (armOf(`user-${i}`) === name) return `user-${i}`
  throw new Error('no id found')
}
const forceError = (fn: () => unknown): ValidationError | undefined => {
  try {
    fn()
  } catch (error) {
    return error as ValidationError
  }
  return undefined
}
/** Let the microtask that delivers a request-path line run. */
const flush = (): Promise<void> => Promise.resolve()
const quiet = (h: Harness): number =>
  h.logs.filter((l) => l.fields.code !== 'EXPOSURES_NOT_RECORDED').length

describe('assignment', () => {
  it('puts valid ids in the arm the core chooses, with the result shape', async () => {
    const { instance } = await paywall()
    for (let i = 0; i < 60; i++) {
      const id = `user-${i}`
      const v = instance.getVariation(id)
      expect(v.variation).toBe(armOf(id))
      expect(v.experiment).toBe(LIVE)
      expect(v.data).toEqual(v.variation === 'control' ? classic : slideshow)
      expect('forced' in v).toBe(false)
    }
    expect(armOf(idIn('control'))).toBe('control')
    expect(instance.getVariation(idIn('slideshow')).data).toEqual(slideshow)
  })

  it('treats 123 and "123" as the same user', async () => {
    const { instance } = await paywall()
    for (const n of [0, 1, 123, 99999, -5]) {
      expect(instance.getVariation(n)).toEqual(instance.getVariation(String(n)))
    }
  })

  it('serves the default with nulls when no experiment is live', async () => {
    const { h, instance } = await paywall({ noLive: true })
    const v = instance.getVariation('user-1')
    expect(v).toEqual({ data: defaults, variation: null, experiment: null })
    expect(v.data).toBe(instance.default)
    expect(quiet(h)).toBe(0)
  })

  it('serves the default with nulls for an instance that has no document', async () => {
    const h = await startHarness()
    const v = h.runtime.getInstance('empty', { default: defaults }).getVariation('u')
    expect(v).toEqual({ data: defaults, variation: null, experiment: null })
  })

  it('serves the default for an experiment whose payload failed the instance check', async () => {
    const { h, instance } = await paywall({ variations: [arm('slideshow', { layout: 'x' })] })
    expect(h.lines('INVALID_PAYLOAD').length).toBeGreaterThan(0)
    for (let i = 0; i < 20; i++) {
      expect(instance.getVariation(`user-${i}`)).toEqual({
        data: defaults,
        variation: null,
        experiment: null,
      })
    }
    expect(h.lines('INVALID_ID')).toHaveLength(0)
  })

  it('follows the next snapshot after a refresh', async () => {
    const { h, instance } = await paywall({ noLive: true })
    expect(instance.getVariation('user-1').experiment).toBeNull()
    await h.adapter.put('paywall', document())
    await h.clock.advance(40_000)
    expect(instance.getVariation('user-1').experiment).toBe(LIVE)
  })
})

describe('invalid ids', () => {
  const bad: unknown[] = [
    '',
    undefined,
    null,
    1.5,
    Number.NaN,
    2 ** 60,
    {},
    [],
    true,
    'a'.repeat(257),
    '\ud800',
  ]

  it('serves the default and logs INVALID_ID with no id in the line or onError', async () => {
    const { h, instance } = await paywall()
    for (const id of bad) {
      const v = (
        instance.getVariation as (id: unknown) => ReturnType<Instance<unknown>['getVariation']>
      )(id)
      expect(v).toEqual({ data: defaults, variation: null, experiment: null })
    }
    await flush()
    expect(h.lines('INVALID_ID')).toHaveLength(1)
    const line = h.lines('INVALID_ID')[0]!
    expect(line.level).toBe('warn')
    expect(line.fields).toEqual({ code: 'INVALID_ID', instance: 'paywall', idType: 'string' })
    expect(h.errors.filter((e) => e.code === 'INVALID_ID')).toHaveLength(1)
    expect(JSON.stringify([h.logs, h.errors])).not.toContain('aaaa')
  })

  it('names the kind of value, never the value', async () => {
    const { h, instance } = await paywall()
    ;(instance.getVariation as (id: unknown) => unknown)({ secret: 'SECRET-ID' })
    await flush()
    expect(h.lines('INVALID_ID')[0]!.fields).toMatchObject({ idType: 'object' })
    expect(JSON.stringify([h.logs, h.errors])).not.toContain('SECRET-ID')
  })

  it('logs once per minute, again when the minute is over', async () => {
    const { h, instance } = await paywall()
    for (let i = 0; i < 50; i++) instance.getVariation('')
    await flush()
    expect(h.lines('INVALID_ID')).toHaveLength(1)
    await h.clock.advance(RATE_LIMIT_WINDOW_MS)
    instance.getVariation('')
    await flush()
    expect(h.lines('INVALID_ID')).toHaveLength(2)
  })

  it('logs for a bad id even when nothing is live, and never for a good one', async () => {
    const { h, instance } = await paywall({ noLive: true })
    instance.getVariation('user-1')
    expect(h.lines('INVALID_ID')).toHaveLength(0)
    instance.getVariation('')
    await flush()
    expect(h.lines('INVALID_ID')).toHaveLength(1)
  })

  it('delivers the line in a microtask after getVariation returns, and queues nothing when muted', async () => {
    const { h, instance } = await paywall()
    instance.getVariation('')
    expect(h.lines('INVALID_ID')).toHaveLength(0)
    expect(h.errors.filter((e) => e.code === 'INVALID_ID')).toHaveLength(0)
    await flush()
    expect(h.lines('INVALID_ID')).toHaveLength(1)
    expect(h.errors.filter((e) => e.code === 'INVALID_ID')).toHaveLength(1)
    expect(h.lines('INVALID_ID')[0]!.fields).toEqual({
      code: 'INVALID_ID',
      instance: 'paywall',
      idType: 'string',
    })
    const logged = h.logs.length
    const reported = h.errors.length
    instance.getVariation('')
    await flush()
    await flush()
    expect(h.logs).toHaveLength(logged)
    expect(h.errors).toHaveLength(reported)
  })

  it('catches a throwing logger and a throwing onError on the request path', async () => {
    const seen: string[] = []
    const { instance } = await paywall(
      {},
      {
        logger: {
          info: () => undefined,
          warn: (_m, fields) => {
            seen.push(String(fields.code))
            if (fields.code === 'INVALID_ID') throw new Error('logger down')
          },
          error: (_m, fields) => {
            seen.push(String(fields.code))
          },
        },
        onError: (info) => {
          if (info.code === 'INVALID_ID') throw new Error('onError down')
        },
      },
    )
    expect(instance.getVariation('')).toEqual({ data: defaults, variation: null, experiment: null })
    await flush()
    await flush()
    expect(seen).toContain('INVALID_ID')
    expect(seen).toContain('HOOK_FAILED')
  })

  it('ignores the id of a forced view', async () => {
    const { h, instance } = await paywall()
    const v = instance.getVariation('', { force: { experiment: LIVE, variation: 'control' } })
    expect(v.forced).toBe(true)
    expect(h.lines('INVALID_ID')).toHaveLength(0)
  })
})

describe('locales', () => {
  const spec: Spec = {
    only: true,
    control: arm('control', classic, {
      'es-mx': { layout: 'clasico-mx' },
      es: { layout: 'clasico' },
      fr: { layout: 'classique' },
    }),
    variations: [
      arm('slideshow', slideshow, {
        'es-mx': { layout: 'diapositivas-mx' },
        es: { layout: 'diapositivas' },
        fr: { layout: 'diaporama' },
      }),
    ],
  }
  const layoutFor = async (locale: unknown, id = idIn('control')) => {
    const { instance } = await paywall(spec)
    const options = locale === undefined ? undefined : { locale: locale as string }
    return (instance.getVariation(id, options).data as { layout: string }).layout
  }

  it('matches the exact tag, in canonical form on both sides', async () => {
    expect(await layoutFor('es-MX')).toBe('clasico-mx')
    expect(await layoutFor('es-mx')).toBe('clasico-mx')
    expect(await layoutFor('ES-mx')).toBe('clasico-mx')
  })

  it('reads an underscore in the request and in a stored tag as a hyphen', async () => {
    expect(await layoutFor('es_MX')).toBe('clasico-mx')
    expect(await layoutFor('es_AR')).toBe('clasico')
    const { instance } = await paywall({
      only: true,
      control: arm('control', classic, { en_US: { layout: 'underscored' } }),
      variations: [arm('slideshow', slideshow, { en_US: { layout: 'underscored-too' } })],
    })
    const served = instance.getVariation(idIn('control'), { locale: 'en-US' })
    expect((served.data as { layout: string }).layout).toBe('underscored')
  })

  it('falls back to the language alone, then to the base payload', async () => {
    expect(await layoutFor('es-AR')).toBe('clasico')
    expect(await layoutFor('es')).toBe('clasico')
    expect(await layoutFor('fr-CA')).toBe('classique')
    expect(await layoutFor('de')).toBe('classic')
    expect(await layoutFor('de-DE')).toBe('classic')
  })

  it('serves each arm its own overlay and keeps unlisted keys from the base', async () => {
    const { instance } = await paywall(spec)
    const v = instance.getVariation(idIn('slideshow'), { locale: 'es-MX' })
    expect(v.data).toEqual({ layout: 'diapositivas-mx', trialDays: 7 })
  })

  it('treats an absent locale, null, a non-string and an ill-formed tag as no locale, silently', async () => {
    const { h, instance } = await paywall(spec)
    const id = idIn('control')
    for (const options of [
      undefined,
      {},
      { locale: null },
      { locale: undefined },
      { locale: 'not a locale!' },
      { locale: '' },
      { locale: 5 },
      null,
    ]) {
      const v = (instance.getVariation as (id: string, o: unknown) => { data: unknown })(
        id,
        options,
      )
      expect(v.data).toEqual(classic)
    }
    expect(quiet(h)).toBe(0)
  })

  it('drops a locale whose merged payload fails the check from every arm', async () => {
    const { h, instance } = await paywall({
      only: true,
      control: arm('control', classic, { fr: { layout: 'classique' }, de: { layout: 'k' } }),
      variations: [arm('slideshow', slideshow, { fr: { trialDays: 'x' }, de: { layout: 'v' } })],
    })
    expect(h.lines('INVALID_PAYLOAD').length).toBeGreaterThan(0)
    expect(instance.getVariation(idIn('control'), { locale: 'fr' }).data).toEqual(classic)
    expect(instance.getVariation(idIn('slideshow'), { locale: 'de' }).data).toEqual({
      layout: 'v',
      trialDays: 7,
    })
  })
})

describe('hostile locale tags', () => {
  it('serve the base payload', async () => {
    const { instance } = await paywall({
      only: true,
      control: arm('control', classic, { es: { layout: 'clasico' } }),
      variations: [arm('slideshow', slideshow, { es: { layout: 'diapositivas' } })],
    })
    for (const locale of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const v = instance.getVariation(idIn('control'), { locale })
      expect(v.data).toEqual(classic)
    }
  })
})

describe('the locale length cap', () => {
  const at35 = 'es-x-aaaaaaaa-bbbbbbbb-cccccccc-ddd'
  const at36 = `${at35}d`
  const capped = async (locale: string, forced = false) => {
    const { h, instance } = await paywall({
      only: true,
      control: arm('control', classic, {
        es: { layout: 'clasico' },
        [at35]: { layout: 'long35' },
        [at36]: { layout: 'long36' },
      }),
      variations: [
        arm('slideshow', slideshow, {
          es: { layout: 'diapositivas' },
          [at35]: { layout: 'long35' },
          [at36]: { layout: 'long36' },
        }),
      ],
    })
    const before = h.logs.length
    const v = forced
      ? instance.getVariation('', { force: { experiment: LIVE, variation: 'control' }, locale })
      : instance.getVariation(idIn('control'), { locale })
    expect(h.logs).toHaveLength(before)
    return v.data
  }

  it('locale_cap_35: a 35-character locale is still matched', async () => {
    expect(at35).toHaveLength(35)
    expect(await capped(at35)).toEqual({ ...classic, layout: 'long35' })
  })

  it('locale_cap_35: a 36-character locale is treated as none, with no log line', async () => {
    expect(at36).toHaveLength(36)
    expect(await capped(at36)).toEqual(classic)
  })

  it('locale_cap_35: a forced view applies the same cap (35 matched, 36 treated as none)', async () => {
    expect(await capped(at35, true)).toEqual({ ...classic, layout: 'long35' })
    expect(await capped(at36, true)).toEqual(classic)
  })

  it("locale_cap_35: a long locale serves the assigned arm's base payload, not the instance default, and records the exposure", async () => {
    const events: ExposureEvent[] = []
    const { instance } = await paywall(
      {
        only: true,
        control: arm('control', classic, { es: { layout: 'clasico' } }),
        variations: [arm('slideshow', slideshow, { es: { layout: 'diapositivas' } })],
      },
      { onExposure: (event: ExposureEvent) => void events.push(event) },
    )
    expect(slideshow).not.toEqual(defaults)
    const v = instance.getVariation(idIn('slideshow'), { locale: at36 })
    expect(v.data).toEqual(slideshow)
    expect(v.variation).toBe('slideshow')
    expect(events.map((event) => event.variation)).toEqual(['slideshow'])
  })

  it('locale_cap_35: a huge locale is treated as none', async () => {
    expect(await capped(`es-${'a'.repeat(100_000)}`)).toEqual(classic)
  })
})

describe('force', () => {
  it.each([
    [LIVE, 'live'],
    [STOPPED, 'stopped'],
    [DRAFT, 'draft'],
  ])('serves a variation of a %s experiment as forced, with no log line', async (experiment) => {
    const { h, instance } = await paywall()
    const before = h.logs.length
    const v = instance.getVariation('anyone', { force: { experiment, variation: 'slideshow' } })
    expect(v).toEqual({ data: slideshow, variation: 'slideshow', experiment, forced: true })
    const control = instance.getVariation('anyone', { force: { experiment, variation: 'control' } })
    expect(control.data).toEqual(classic)
    expect(h.logs).toHaveLength(before)
    expect(h.errors).toHaveLength(0)
  })

  it('serves the forced variation whatever the id would have given', async () => {
    const { instance } = await paywall()
    const force = { experiment: LIVE, variation: 'slideshow' }
    expect(instance.getVariation(idIn('control'), { force }).variation).toBe('slideshow')
  })

  it('applies a locale to a forced view', async () => {
    const { instance } = await paywall({
      control: arm('control', classic, { es: { layout: 'clasico' } }),
      variations: [arm('slideshow', slideshow, { es: { layout: 'diapositivas' } })],
    })
    const v = instance.getVariation('u', {
      locale: 'es-MX',
      force: { experiment: DRAFT, variation: 'slideshow' },
    })
    expect(v.data).toEqual({ layout: 'diapositivas', trialDays: 7 })
  })

  it('throws FORCE_UNRESOLVED (a ValidationError) for an unknown experiment, variation, or archived experiment', async () => {
    const { instance } = await paywall()
    const bad: unknown[] = [
      { experiment: 'nope', variation: 'control' },
      { experiment: LIVE, variation: 'nope' },
      { experiment: LIVE },
      { variation: 'control' },
      { experiment: 1, variation: 'control' },
      null,
      'paywall-2026',
    ]
    for (const force of bad) {
      const error = forceError(() =>
        (instance.getVariation as (id: string, o: unknown) => unknown)('u', { force }),
      )
      expect(error?.code).toBe('FORCE_UNRESOLVED')
      expect(error?.name).toBe('ValidationError')
    }
  })

  it('does not find an archived experiment, which the snapshot drops', async () => {
    const h = await startHarness(async (a) => {
      const { archiveExperiment } = await import('@/core/lifecycle.js')
      await a.put(
        'paywall',
        archiveExperiment(document({ noLive: true, only: true }), LIVE, meta()),
      )
    })
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    expect(
      forceError(() =>
        instance.getVariation('u', { force: { experiment: LIVE, variation: 'control' } }),
      )?.code,
    ).toBe('FORCE_UNRESOLVED')
  })

  it('cannot force an experiment whose payload failed the instance check', async () => {
    const { instance } = await paywall({ variations: [arm('slideshow', { layout: 'x' })] })
    const error = forceError(() =>
      instance.getVariation('u', { force: { experiment: LIVE, variation: 'control' } }),
    )
    expect(error?.code).toBe('FORCE_UNRESOLVED')
  })

  it('never puts an id, payload or name in the error message', async () => {
    const { instance } = await paywall()
    const error = forceError(() =>
      instance.getVariation('SECRET-ID', {
        force: { experiment: 'SECRET-EXP', variation: 'SECRET-VAR' },
      }),
    )
    expect(error?.message).not.toMatch(/SECRET/)
  })
})

describe('frozen data', () => {
  it('rejects a change in strict mode and leaves the next call unaffected', async () => {
    const { instance } = await paywall()
    const id = idIn('slideshow')
    const first = instance.getVariation(id)
    expect(Object.isFrozen(first.data)).toBe(true)
    expect(() => {
      ;(first.data as { layout: string }).layout = 'hacked'
    }).toThrow(TypeError)
    expect(() => {
      ;(first.data as Record<string, unknown>)['extra'] = 1
    }).toThrow(TypeError)
    expect(instance.getVariation(id).data).toEqual(slideshow)
    const d = instance.getVariation('')
    expect(() => {
      ;(d.data as { layout: string }).layout = 'hacked'
    }).toThrow(TypeError)
    expect(instance.getVariation('').data).toEqual(defaults)
  })

  it('freezes a locale payload and the result object', async () => {
    const { instance } = await paywall({
      only: true,
      control: arm('control', classic, { es: { layout: 'a' } }),
      variations: [arm('slideshow', slideshow, { es: { layout: 'b' } })],
    })
    const v = instance.getVariation(idIn('control'), { locale: 'es' })
    expect(Object.isFrozen(v.data)).toBe(true)
    expect(Object.isFrozen(v)).toBe(true)
  })
})
