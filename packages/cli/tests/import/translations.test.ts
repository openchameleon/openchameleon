import { describe, expect, it } from 'vitest'
import { OpenChameleon, type JsonValue, type Logger } from 'openchameleon'
import { overlayFor, unchanged } from '@/import/translations.js'
import { scratchStore } from '@/scratch-store.js'

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

const base = {
  headline: { title: 'Try it free' },
  'button.label': 'Go',
  cta: [{ label: 'Start' }, { label: 'Skip' }],
  price: 5,
}

/** What the library itself serves for an overlay on a payload. */
async function merged(payload: JsonValue, overlay: JsonValue): Promise<unknown> {
  const chameleon = await OpenChameleon.create({ storage: scratchStore(), logger: SILENT })
  try {
    // Its own `validate`, so the merge is seen whatever shapes it joins.
    const accepts = (_: unknown): _ is string => true
    const instance = chameleon.getInstance<string>('i', { default: '', validate: accepts })
    const arm = { data: payload as string, locales: { es: overlay as string } }
    await instance.createExperiment(
      { name: 'e' },
      { name: 'a', ...arm },
      [{ name: 'b', ...arm }],
      [50, 50],
    )
    const served = instance.getVariation('x', {
      force: { experiment: 'e', variation: 'a' },
      locale: 'es',
    })
    return JSON.parse(JSON.stringify(served.data))
  } finally {
    await chameleon.close()
  }
}

describe('a translation is what users were served', () => {
  it.each<[string, JsonValue, JsonValue, JsonValue]>([
    [
      'only the changed key of a nested object',
      base,
      { ...base, headline: { title: 'Hola' } },
      { headline: { title: 'Hola' } },
    ],
    [
      'keys the translation added, such as what a dotted translate key left',
      base,
      { ...base, button: { label: 'Ir' } },
      { button: { label: 'Ir' } },
    ],
    [
      'a changed array whole',
      base,
      { ...base, cta: [{ label: 'Ir' }, { label: 'Skip' }] },
      { cta: [{ label: 'Ir' }, { label: 'Skip' }] },
    ],
    ['an array at the root', [{ t: 'Go' }], [{ t: 'Ir' }], [{ t: 'Ir' }]],
    ['nested arrays', { r: [[{ t: 'Go' }]] }, { r: [[{ t: 'Ir' }]] }, { r: [[{ t: 'Ir' }]] }],
    ['text in place of an object', { a: { b: 1 } }, { a: 'uno' }, { a: 'uno' }],
    ['the same payload, as an empty overlay', base, structuredClone(base), {}],
    ['the same array, as itself', ['a'], ['a'], ['a']],
  ])('keeps the smallest overlay for %s', async (_, payload, served, wanted) => {
    const overlay = overlayFor(payload, served)
    expect(overlay).toEqual(wanted)
    expect(await merged(payload, overlay as JsonValue)).toEqual(served)
  })

  it.each<[string, JsonValue, JsonValue]>([
    ['at the root', { a: 1, b: 2 }, { a: 1 }],
    ['deeper', { a: { b: 1, c: 2 } }, { a: { b: 1 } }],
  ])(
    'has no overlay when the translation lacks a key the payload has, %s',
    (_, payload, served) => {
      expect(overlayFor(payload, served)).toBeUndefined()
    },
  )

  it('serves the payload itself for a locale an arm has no translation for', async () => {
    for (const payload of [base, ['a'], 'text'] as JsonValue[]) {
      expect(await merged(payload, unchanged(payload))).toEqual(payload)
    }
  })
})
