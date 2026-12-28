/**
 * The import repeats two rules of the library: the shape comparison, to name the place that differs,
 * and the reading of a locale tag. Each is compared with what the library does over many values.
 */
import { describe, expect, it } from 'vitest'
import { OpenChameleon, type JsonValue, type Logger } from 'openchameleon'
import { localeOf } from '@/import/locale-tag.js'
import { firstMismatch } from '@/import/shape-mismatch.js'
import { scratchStore } from '@/scratch-store.js'

const SILENT: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

/** A repeatable source of whole numbers below `n`. */
function chance(seed: number): (n: number) => number {
  let state = seed
  return (n) => {
    state = (state * 48271) % 2147483647
    return state % n
  }
}

const KEYS = ['a', 'b', 'c', 'toString', 'valueOf', 'x.y', '']

function value(random: (n: number) => number, depth: number): JsonValue {
  switch (random(depth > 2 ? 4 : 6)) {
    case 0:
      return null
    case 1:
      return random(2) === 0
    case 2:
      return random(3)
    case 3:
      return ['', 't', '0'][random(3)] as string
    case 4:
      return Array.from({ length: random(3) }, () => value(random, depth + 1))
    default:
      return Object.fromEntries(
        Array.from({ length: random(4) }, () => [
          KEYS[random(KEYS.length)] as string,
          value(random, depth + 1),
        ]),
      )
  }
}

/** `from` with a few places changed, so that about half of the pairs still fit. */
function near(random: (n: number) => number, from: JsonValue, depth: number): JsonValue {
  if (random(8) === 0) return value(random, depth)
  if (Array.isArray(from)) return from.map((item) => near(random, item, depth + 1))
  if (typeof from !== 'object' || from === null) return from
  return Object.fromEntries(
    Object.entries(from)
      .filter(() => random(10) !== 0)
      .map(([key, under]) => [key, near(random, under, depth + 1)]),
  )
}

describe('the import reads as the library does', () => {
  it('finds a shape mismatch exactly when the library refuses the payload', async () => {
    const random = chance(7)
    const chameleon = await OpenChameleon.create({ storage: scratchStore(), logger: SILENT })
    const seen = { fits: 0, differs: 0 }
    try {
      for (let i = 0; i < 600; i += 1) {
        const shape = value(random, 0)
        const payload = near(random, shape, 0)
        const instance = chameleon.getInstance<JsonValue>(`i${i}`, { default: shape })
        const refused = await instance
          .createExperiment(
            { name: 'e' },
            { name: 'a', data: payload },
            [{ name: 'b', data: payload }],
            [50, 50],
          )
          .then(
            () => false,
            (error: { code?: string }) => {
              expect(error.code).toBe('INVALID_PAYLOAD')
              return true
            },
          )
        expect(firstMismatch(shape, payload) !== undefined, JSON.stringify([shape, payload])).toBe(
          refused,
        )
        seen[refused ? 'differs' : 'fits'] += 1
      }
    } finally {
      await chameleon.close()
    }
    expect(Math.min(seen.fits, seen.differs)).toBeGreaterThan(100)
  })

  it('reads a locale tag exactly when the library does, and as the same locale', async () => {
    const random = chance(11)
    const PARTS = [
      'en',
      'ES',
      'zh',
      'iw',
      'x',
      'u',
      'us',
      'US',
      'Hant',
      '419',
      'co',
      'a',
      '!',
      '',
      ' ',
    ]
    const chameleon = await OpenChameleon.create({ storage: scratchStore(), logger: SILENT })
    const seen = { read: 0, refused: 0 }
    try {
      for (let i = 0; i < 600; i += 1) {
        const tag = Array.from({ length: 1 + random(3) }, () => PARTS[random(PARTS.length)]).join(
          ['-', '_'][random(2)],
        )
        if (tag === '') continue
        const instance = chameleon.getInstance<JsonValue>(`i${i}`, { default: { t: '' } })
        const arm = { data: { t: 'base' }, locales: { [tag]: { t: 'translated' } } }
        const accepted = await instance
          .createExperiment({ name: 'e' }, { name: 'a', ...arm }, [{ name: 'b', ...arm }], [50, 50])
          .then(
            () => true,
            () => false,
          )
        const wanted = localeOf(tag)
        expect(accepted, tag).toBe(wanted !== undefined)
        if (wanted === undefined) {
          seen.refused += 1
          continue
        }
        const served: unknown = instance.getVariation('x', {
          force: { experiment: 'e', variation: 'a' },
          locale: wanted,
        })
        const { data } = served as { readonly data: unknown }
        expect(data, `${tag} -> ${wanted}`).toEqual({ t: 'translated' })
        seen.read += 1
      }
    } finally {
      await chameleon.close()
    }
    expect(Math.min(seen.read, seen.refused)).toBeGreaterThan(50)
  })
})
