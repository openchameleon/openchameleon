import { describe, expect, it } from 'vitest'
import type { ValidationError } from '@/core/errors.js'
import { arm, doc, startHarness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000
const SECRET = 'SECRET-PAYLOAD-9'
const defaults = { layout: 'classic', trialDays: 7 }
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn()
  } catch (error) {
    return (error as ValidationError).code
  }
  return undefined
}

describe('getInstance', () => {
  it('returns the same instance for the same name and default', async () => {
    const h = await startHarness()
    const first = h.runtime.getInstance('paywall', { default: defaults })
    expect(h.runtime.getInstance('paywall', { default: { trialDays: 7, layout: 'classic' } })).toBe(
      first,
    )
    expect(first.name).toBe('paywall')
    expect(first.default).toEqual(defaults)
    expect(Object.isFrozen(first.default)).toBe(true)
  })

  it('throws DEFAULT_MISMATCH for the same name with a different default', async () => {
    const h = await startHarness()
    h.runtime.getInstance('paywall', { default: defaults })
    expect(
      codeOf(() =>
        h.runtime.getInstance('paywall', { default: { layout: 'classic', trialDays: 8 } }),
      ),
    ).toBe('DEFAULT_MISMATCH')
    expect(codeOf(() => h.runtime.getInstance('paywall', { default: { layout: 'classic' } }))).toBe(
      'DEFAULT_MISMATCH',
    )
    expect(codeOf(() => h.runtime.getInstance('paywall', { default: [] }))).toBe('DEFAULT_MISMATCH')
  })

  it('throws INVALID_NAME for a name that breaks the grammar', async () => {
    const h = await startHarness()
    for (const name of ['', 'Paywall', '../x', 'a/b', 'a'.repeat(65)]) {
      expect(
        codeOf(() => h.runtime.getInstance(name, { default: 1 })),
        name,
      ).toBe('INVALID_NAME')
    }
  })

  it('throws INVALID_PAYLOAD for a default that is not plain JSON data', async () => {
    const h = await startHarness()
    expect(codeOf(() => h.runtime.getInstance('a', { default: undefined }))).toBe('INVALID_PAYLOAD')
    expect(codeOf(() => h.runtime.getInstance('b', { default: () => 1 }))).toBe('INVALID_PAYLOAD')
    expect(codeOf(() => h.runtime.getInstance('c', { default: new Date() }))).toBe(
      'INVALID_PAYLOAD',
    )
  })

  it('throws INVALID_PAYLOAD at once when the default fails its own validate', async () => {
    const h = await startHarness()
    const never = (_p: unknown): _p is typeof defaults => false
    expect(
      codeOf(() => h.runtime.getInstance('paywall', { default: defaults, validate: never })),
    ).toBe('INVALID_PAYLOAD')
    const throws = (_p: unknown): _p is typeof defaults => {
      throw new Error('boom')
    }
    expect(
      codeOf(() => h.runtime.getInstance('paywall', { default: defaults, validate: throws })),
    ).toBe('INVALID_PAYLOAD')
    const truthy = ((p: unknown) => ({ p })) as unknown as (p: unknown) => p is typeof defaults
    expect(
      codeOf(() => h.runtime.getInstance('paywall', { default: defaults, validate: truthy })),
    ).toBe('INVALID_PAYLOAD')
    // None of those left an instance behind.
    expect(h.runtime.getInstance('paywall', { default: { other: 1 } }).default).toEqual({
      other: 1,
    })
  })
})

describe('stored payloads are checked against the default, at getInstance and at every refresh', () => {
  const badPayload = { layout: 'slideshow', trialDays: SECRET }

  it('INVALID_PAYLOAD at getInstance: the experiment is not served, and the line names where, never what', async () => {
    const h = await startHarness(async (a) =>
      a.put('paywall', doc({ state: 'live', variations: [arm('slideshow', badPayload)] })),
    )
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(0)
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    const [line] = h.lines('INVALID_PAYLOAD')
    expect(line).toMatchObject({
      level: 'error',
      fields: {
        code: 'INVALID_PAYLOAD',
        instance: 'paywall',
        experiment: 'paywall-2026',
        variation: 'slideshow',
      },
    })
    expect(instance.view().active?.servable).toBe(false)
    expect(h.errors).toEqual([
      expect.objectContaining({ code: 'INVALID_PAYLOAD', instance: 'paywall' }),
    ])
    expect(JSON.stringify([h.logs, h.errors])).not.toContain(SECRET)
  })

  it('INVALID_PAYLOAD at a refresh, and served again once the payload is fixed', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    expect(instance.view().active?.servable).toBe(true)
    await h.adapter.put(
      'paywall',
      doc({ state: 'live', variations: [arm('slideshow', badPayload)] }),
    )
    await h.clock.advance(INTERVAL)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(1)
    expect(JSON.stringify([h.logs, h.errors])).not.toContain(SECRET)
    expect(instance.view().active?.servable).toBe(false)
    await h.adapter.put('paywall', doc({ state: 'live' }))
    await h.clock.advance(INTERVAL)
    expect(instance.view().active?.servable).toBe(true)
  })

  it('checks every experiment that is not archived, drafts and stopped ones included', async () => {
    const h = await startHarness(async (a) =>
      a.put('paywall', doc({ control: arm('control', { layout: 1 }) })),
    )
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    expect(instance.view().experiments[0]?.servable).toBe(false)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(1)
  })

  it('validate replaces the shape check: payloads that differ from the default on purpose pass', async () => {
    const h = await startHarness(async (a) =>
      a.put(
        'paywall',
        doc({ state: 'live', control: arm('control', {}), variations: [arm('b', { x: 1 })] }),
      ),
    )
    const isObject = (p: unknown): p is Record<string, unknown> =>
      typeof p === 'object' && p !== null && !Array.isArray(p)
    const instance = h.runtime.getInstance('paywall', { default: defaults, validate: isObject })
    expect(instance.view().active?.servable).toBe(true)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(0)
  })

  it('validate alone applies: a payload with the default shape fails it', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const onlyNumbers = (p: unknown): p is number => typeof p === 'number'
    const instance = h.runtime.getInstance('paywall', { default: 1, validate: onlyNumbers })
    expect(instance.view().active?.servable).toBe(false)
  })

  it('treats a validate that throws on a stored payload as a failure of that payload', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const boom = (p: unknown): p is typeof defaults => {
      if (typeof p === 'object' && p !== null && 'trialDays' in p) throw new Error('boom')
      return true
    }
    // The default is {} so it passes; the stored payloads throw.
    const instance = h.runtime.getInstance('paywall', { default: {}, validate: boom as never })
    expect(instance.view().active?.servable).toBe(false)
  })
})

describe('locale overlays are merged at load', () => {
  const overlayed = (esControl: unknown, esB: unknown, extra: Record<string, unknown> = {}) =>
    doc({
      state: 'live',
      control: arm('control', defaults, { es: esControl, ...extra }),
      variations: [arm('slideshow', { layout: 'slideshow', trialDays: 7 }, { es: esB, ...extra })],
    })

  it('merges each overlay over its arm base payload and keys it by the canonical tag', async () => {
    const h = await startHarness(async (a) =>
      a.put(
        'paywall',
        doc({
          state: 'live',
          control: arm('control', defaults, { 'es-mx': { layout: 'clásico' } }),
          variations: [
            arm(
              'slideshow',
              { layout: 'slideshow', trialDays: 7 },
              { 'ES-mx': { layout: 'presentación' } },
            ),
          ],
        }),
      ),
    )
    const active = h.runtime.getInstance('paywall', { default: defaults }).view().active
    expect([...(active?.arms[0]?.servedLocales.keys() ?? [])]).toEqual(['es-MX'])
    expect(active?.arms[0]?.servedLocales.get('es-MX')?.data).toEqual({
      layout: 'clásico',
      trialDays: 7,
    })
    expect(active?.arms[1]?.servedLocales.get('es-MX')?.data).toEqual({
      layout: 'presentación',
      trialDays: 7,
    })
    expect(active?.arms[0]?.served.data).toEqual(defaults)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(0)
  })

  it('ignores a locale whose merged payload fails, for every arm, and logs it', async () => {
    const h = await startHarness(async (a) =>
      a.put(
        'paywall',
        overlayed(
          { trialDays: SECRET },
          { layout: 'presentación' },
          { fr: { layout: 'classique' } },
        ),
      ),
    )
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    const active = instance.view().active
    expect(active?.servable).toBe(true)
    // `es` failed on the control, so the variation loses it too: no arm differs in language.
    expect([...(active?.arms[0]?.servedLocales.keys() ?? [])]).toEqual(['fr'])
    expect([...(active?.arms[1]?.servedLocales.keys() ?? [])]).toEqual(['fr'])
    const [line] = h.lines('INVALID_PAYLOAD')
    expect(line?.fields).toMatchObject({
      instance: 'paywall',
      experiment: 'paywall-2026',
      variation: 'control',
    })
    expect(JSON.stringify([h.logs, h.errors])).not.toContain(SECRET)
  })

  it('applies the same rule when the failing locale arrives with a refresh', async () => {
    const h = await startHarness(async (a) =>
      a.put('paywall', overlayed({ layout: 'clásico' }, { layout: 'presentación' })),
    )
    const instance = h.runtime.getInstance('paywall', { default: defaults })
    expect(instance.view().active?.arms[0]?.servedLocales.has('es')).toBe(true)
    await h.adapter.put('paywall', overlayed({ layout: 'clásico' }, { trialDays: 'x' }))
    await h.clock.advance(INTERVAL)
    expect(instance.view().active?.arms[0]?.servedLocales.size).toBe(0)
    expect(instance.view().active?.arms[1]?.servedLocales.size).toBe(0)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(1)
  })
})

describe('getAllInstances and getActiveInstances are derived from the store', () => {
  it('lists an instance once it has a document, and an instance is active while it has a live experiment', async () => {
    const h = await startHarness(async (a) => {
      await a.put('zeta', doc({ name: 'z', state: 'live' }))
      await a.put('alpha', doc({ name: 'a' }))
      await a.put('mid', doc({ name: 'm', state: 'live' }))
    })
    expect(h.chameleon.getAllInstances()).toEqual(['alpha', 'mid', 'zeta'])
    expect(h.chameleon.getActiveInstances()).toEqual(['mid', 'zeta'])
    // A handle for an instance with no document does not make it appear.
    h.runtime.getInstance('declared-in-code', { default: 1 })
    expect(h.chameleon.getAllInstances()).toEqual(['alpha', 'mid', 'zeta'])
  })
})
