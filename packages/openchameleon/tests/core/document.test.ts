import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  DEFAULT_MAX_DOCUMENT_BYTES,
  FORMAT_VERSION,
  parseDocument,
  serializeDocument,
  validateDocument,
} from '@/core/document.js'
import type { DocumentProblem, DocumentRule, StoredDocument } from '@/core/document.js'
import { ValidationError } from '@/core/errors.js'
import { isTextWithoutControls } from '@/core/names.js'
import { OLD_FORMAT_ADVICE } from '../helpers/runtime-kit.js'

const MARKER = 'zq9-unique-marker-4471'

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

/** The format's documented example document, as the one compact line it is stored as. */
const SPEC_EXAMPLE =
  '{"formatVersion":2,"experiments":[{"name":"paywall-2026","label":"Paywall test, 2026","unit":"user",' +
  '"seed":2903771455,"algorithmVersion":2,"splits":[5000,5000],' +
  '"control":{"name":"control","data":{"layout":"classic","trialDays":7},"locales":{"es":{"layout":"clásico"}}},' +
  '"variations":[{"name":"slideshow","data":{"layout":"slideshow","trialDays":7},"locales":{"es":{"layout":"presentación"}}}],' +
  '"continueFrom":"paywall-2025","history":[' +
  '{"change":"create","at":"2026-03-01T10:00:00.000Z","revision":1,"operator":"sk"},' +
  '{"change":"activate","at":"2026-03-02T09:00:00.000Z","revision":1,"operator":"sk"}]}]}'

type Raw = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

function baseExperiment(name = 'paywall-2026'): Raw {
  return {
    name,
    unit: 'user',
    seed: 2903771455,
    algorithmVersion: 2,
    splits: [5000, 5000],
    control: { name: 'control', data: { layout: 'classic' } },
    variations: [{ name: 'slideshow', data: { layout: 'slideshow' } }],
    history: [{ change: 'create', at: '2026-03-01T10:00:00.000Z', revision: 1 }],
  }
}

function baseDoc(): Raw {
  return { formatVersion: 2, experiments: [baseExperiment()] }
}

/** A valid document with `change` applied to a copy of its first experiment. */
function withExperiment(change: (experiment: Raw) => void): Raw {
  const doc = baseDoc()
  change(doc.experiments[0])
  return doc
}

/** Two experiments: `paywall-2026` was live and `other` was a draft until they swapped. */
function swapDoc(): Raw {
  const doc = baseDoc()
  const other = baseExperiment('other')
  doc.experiments[0].history.push(
    { change: 'activate', at: '2026-03-02T09:00:00.000Z', revision: 1 },
    { change: 'swap', at: '2026-03-03T09:00:00.000Z', revision: 1, with: 'other', operator: 'sk' },
  )
  other.history.push({
    change: 'swap',
    at: '2026-03-03T09:00:00.000Z',
    revision: 1,
    with: 'paywall-2026',
    operator: 'sk',
  })
  doc.experiments.push(other)
  return doc
}

function problemOf(raw: unknown, options?: { maxDocumentBytes?: number }): DocumentProblem {
  const result = parseDocument(encode(JSON.stringify(raw)), options)
  if (result.ok) throw new Error('expected the document to be refused')
  return result.problem
}

function expectRefused(raw: unknown, rule: DocumentRule, path?: string): void {
  const found = problemOf(raw)
  expect(found.rule).toBe(rule)
  if (path !== undefined) expect(found.path).toBe(path)
}

describe('parseDocument: a valid document', () => {
  it('reads the documented example', () => {
    const result = parseDocument(encode(SPEC_EXAMPLE))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const exp = result.document.experiments[0]!
    expect(result.document.formatVersion).toBe(FORMAT_VERSION)
    expect(exp.name).toBe('paywall-2026')
    expect(exp.splits).toEqual([5000, 5000])
    expect(exp.control.locales).toEqual({ es: { layout: 'clásico' } })
    expect(exp.history.map((entry) => entry.change)).toEqual(['create', 'activate'])
  })

  it('returns a deep-frozen document of objects with no prototype', () => {
    const result = parseDocument(encode(SPEC_EXAMPLE))
    if (!result.ok) throw new Error('expected ok')
    const exp = result.document.experiments[0]!
    for (const value of [
      result.document,
      result.document.experiments,
      exp,
      exp.splits,
      exp.control,
      exp.control.data,
      exp.history,
    ]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(Object.getPrototypeOf(exp.control.data)).toBeNull()
    expect(() => {
      ;(exp.control.data as { layout: string }).layout = 'x'
    }).toThrow(TypeError)
  })

  it('ignores fields it does not know and does not return them', () => {
    const raw = withExperiment((e) => {
      e.future = { x: 1 }
      e.control.extra = 1
      e.history[0].note = 'n'
    })
    raw.topLevelExtra = true
    const result = parseDocument(encode(JSON.stringify(raw)))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(JSON.stringify(result.document)).not.toContain('future')
    expect(JSON.stringify(result.document)).not.toContain('topLevelExtra')
    expect(decode(serializeDocument(result.document))).toBe(JSON.stringify(baseDoc()))
  })

  it('accepts an empty experiment list and a 0% arm', () => {
    expect(parseDocument(encode('{"formatVersion":2,"experiments":[]}')).ok).toBe(true)
    expect(
      parseDocument(encode(JSON.stringify(withExperiment((e) => (e.splits = [0, 10000]))))).ok,
    ).toBe(true)
  })

  it('accepts payloads that are any JSON value', () => {
    const raw = withExperiment((e) => {
      e.control.data = 'text'
      e.variations[0].data = [1, 2, { a: null }]
    })
    expect(parseDocument(encode(JSON.stringify(raw))).ok).toBe(true)
  })
})

describe('size: larger than maxDocumentBytes is refused', () => {
  it('on read, by length alone and before the bytes are decoded or parsed', () => {
    const notJsonNorUtf8 = new Uint8Array(2000).fill(0xff)
    const result = parseDocument(notJsonNorUtf8, { maxDocumentBytes: 1000 })
    expect(result).toEqual({
      ok: false,
      problem: {
        rule: 'size',
        path: '',
        message: 'the document is 2000 bytes, over the limit of 1000',
      },
    })
  })

  it('accepts exactly maxDocumentBytes and refuses one byte more', () => {
    const bytes = encode(SPEC_EXAMPLE)
    expect(parseDocument(bytes, { maxDocumentBytes: bytes.byteLength }).ok).toBe(true)
    expect(parseDocument(bytes, { maxDocumentBytes: bytes.byteLength - 1 }).ok).toBe(false)
  })

  it('defaults to 1 MiB', () => {
    expect(DEFAULT_MAX_DOCUMENT_BYTES).toBe(1_048_576)
    expect(parseDocument(new Uint8Array(DEFAULT_MAX_DOCUMENT_BYTES + 1)).ok).toBe(false)
  })

  it('on write, throws DOCUMENT_TOO_LARGE with the sizes and how to free space, and no payload', () => {
    const doc = parseDocument(encode(SPEC_EXAMPLE))
    if (!doc.ok) throw new Error('expected ok')
    const size = encode(SPEC_EXAMPLE).byteLength
    let thrown: unknown
    try {
      serializeDocument(doc.document, { maxDocumentBytes: size - 1 })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ValidationError)
    const error = thrown as ValidationError
    expect(error.code).toBe('DOCUMENT_TOO_LARGE')
    expect(error.message).toContain(`${size} bytes`)
    expect(error.message).toContain(`limit of ${size - 1}`)
    expect(error.message).toContain('delete archived experiments')
    expect(error.message).not.toContain('classic')
    expect(serializeDocument(doc.document, { maxDocumentBytes: size }).byteLength).toBe(size)
  })

  it('counts UTF-8 bytes, not characters, on write', () => {
    const raw = withExperiment((e) => (e.control.data = { t: 'é'.repeat(100) }))
    const doc = parseDocument(encode(JSON.stringify(raw)))
    if (!doc.ok) throw new Error('expected ok')
    const bytes = serializeDocument(doc.document)
    expect(bytes.byteLength).toBeGreaterThan(decode(bytes).length)
    expect(() =>
      serializeDocument(doc.document, { maxDocumentBytes: decode(bytes).length }),
    ).toThrow(/DOCUMENT_TOO_LARGE|bytes/)
  })

  it('refuses a maxDocumentBytes that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => parseDocument(encode('{}'), { maxDocumentBytes: bad })).toThrow(RangeError)
    }
  })

  it('accepts a maxDocumentBytes of 1, the smallest positive integer, and refuses 0', () => {
    expect(() => parseDocument(encode('{}'), { maxDocumentBytes: 1 })).not.toThrow()
    expect(() => parseDocument(encode('{}'), { maxDocumentBytes: 0 })).toThrow(RangeError)
  })
})

describe('encoding and JSON: bytes that are not a document', () => {
  it('refuses invalid UTF-8', () => {
    expect(parseDocument(new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]))).toMatchObject({
      ok: false,
      problem: { rule: 'encoding' },
    })
    expect(parseDocument(new Uint8Array([0xed, 0xa0, 0x80]))).toMatchObject({
      ok: false,
      problem: { rule: 'encoding' },
    })
  })

  it('refuses a byte order mark, since the text is then not JSON', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(SPEC_EXAMPLE)])
    expect(parseDocument(bytes)).toMatchObject({ ok: false, problem: { rule: 'json' } })
  })

  it.each(['', 'not json', '{"formatVersion":2,', 'undefined', "{'a':1}", '{"a":1}{"b":2}'])(
    'refuses non-JSON %j',
    (text) => {
      expect(parseDocument(encode(text))).toMatchObject({ ok: false, problem: { rule: 'json' } })
    },
  )

  it('refuses a number that JSON cannot hold as a finite value', () => {
    const text = SPEC_EXAMPLE.replace('"trialDays":7}', '"trialDays":1e999}')
    expect(parseDocument(encode(text))).toMatchObject({ ok: false, problem: { rule: 'json' } })
  })

  it.each(['null', '[]', '1', '"x"', 'true'])('refuses %s as a document', (text) => {
    expect(parseDocument(encode(text))).toMatchObject({ ok: false, problem: { rule: 'structure' } })
  })
})

describe('forbidden keys: __proto__, constructor and prototype', () => {
  const keys = ['__proto__', 'constructor', 'prototype']

  it('reports a newer formatVersion as newer even when the document also holds a forbidden key', () => {
    const text = SPEC_EXAMPLE.replace(
      '{"formatVersion":2,',
      '{"__proto__":{"polluted":true},"formatVersion":3,',
    )
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'formatVersion', path: 'formatVersion' },
    })
  })

  it('refuses -0 as a split count, so no stored count is -0', () => {
    const text = SPEC_EXAMPLE.replace('"splits":[5000,5000]', '"splits":[-0,10000]')
    expect(text).not.toBe(SPEC_EXAMPLE)
    expect(parseDocument(encode(text))).toMatchObject({ ok: false, problem: { rule: 'splits' } })
  })

  it.each(keys)('refuses %s at the top level', (key) => {
    const text = SPEC_EXAMPLE.replace(
      '{"formatVersion":2,',
      `{"${key}":{"polluted":true},"formatVersion":2,`,
    )
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'forbiddenKey' },
    })
  })

  it.each(keys)('refuses %s in a payload', (key) => {
    const text = SPEC_EXAMPLE.replace(
      '"layout":"classic"',
      `"layout":"classic","${key}":{"polluted":true}`,
    )
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'forbiddenKey', path: 'experiments[0].control.data' },
    })
  })

  it.each(keys)('refuses %s in a locale overlay', (key) => {
    const text = SPEC_EXAMPLE.replace('"layout":"clásico"', `"layout":"clásico","${key}":1`)
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'forbiddenKey', path: 'experiments[0].control.locales.*' },
    })
  })

  it('refuses a JSON-escaped "__proto__" key', () => {
    const text = SPEC_EXAMPLE.replace(
      '"layout":"classic"',
      '"layout":"classic","\\u005f\\u005fproto\\u005f\\u005f":{"polluted":true}',
    )
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'forbiddenKey' },
    })
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('refuses a forbidden key in a field the format does not know', () => {
    const text = SPEC_EXAMPLE.replace(
      '{"formatVersion":2,',
      '{"future":[{"constructor":1}],"formatVersion":2,',
    )
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: { rule: 'forbiddenKey' },
    })
  })

  it('does not refuse a payload value that merely spells a forbidden word', () => {
    const raw = withExperiment(
      (e) => (e.control.data = { layout: '__proto__', constructorName: 'prototype' }),
    )
    expect(parseDocument(encode(JSON.stringify(raw))).ok).toBe(true)
  })

  it('refuses on write a document built with such a key', () => {
    const data = JSON.parse('{"__proto__":{"polluted":true}}') as unknown
    const raw = withExperiment((e) => (e.control.data = data))
    expect(() => serializeDocument(raw as unknown as StoredDocument)).toThrow(
      expect.objectContaining({ code: 'INVALID_PAYLOAD' }) as Error,
    )
  })
})

describe('depth: no limit, and no overflow', () => {
  it('reads a payload nested 100,000 levels deep and writes it back byte for byte', () => {
    const depth = 100_000
    const nested = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth)
    const text = SPEC_EXAMPLE.replace('{"layout":"classic","trialDays":7}', nested)
    const bytes = encode(text)
    const result = parseDocument(bytes, { maxDocumentBytes: bytes.byteLength })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(decode(serializeDocument(result.document, { maxDocumentBytes: bytes.byteLength }))).toBe(
      text,
    )
  })

  it('reads a payload of 100,000 nested arrays', () => {
    const text = SPEC_EXAMPLE.replace(
      '{"layout":"classic","trialDays":7}',
      '['.repeat(100_000) + ']'.repeat(100_000),
    )
    expect(parseDocument(encode(text), { maxDocumentBytes: encode(text).byteLength }).ok).toBe(true)
  })
})

describe('formatVersion', () => {
  it('refuses a version higher than the reader knows', () => {
    expectRefused({ ...baseDoc(), formatVersion: 3 }, 'formatVersion', 'formatVersion')
    expectRefused({ formatVersion: 99 }, 'formatVersion')
  })

  it.each([0, -1, 1.5, '1', null, undefined])('refuses a formatVersion that is %j', (version) => {
    expectRefused({ ...baseDoc(), formatVersion: version }, 'structure', 'formatVersion')
  })

  it('refuses an experiments field that is not an array', () => {
    expectRefused({ formatVersion: 2, experiments: {} }, 'structure', 'experiments')
    expectRefused({ formatVersion: 2 }, 'structure', 'experiments')
  })
})

describe('names', () => {
  const hostile = ['../x', 'a/b', 'Upper', 'x'.repeat(65), '', 'a\u0000b', '-lead', 'a.b', ' a']

  it.each(hostile)('refuses the experiment name %j', (name) => {
    expectRefused(
      withExperiment((e) => (e.name = name)),
      'name',
      'experiments[0].name',
    )
  })

  it.each(hostile)('refuses the variation name %j, for the control and a variation', (name) => {
    expectRefused(
      withExperiment((e) => (e.control.name = name)),
      'name',
      'experiments[0].control.name',
    )
    expectRefused(
      withExperiment((e) => (e.variations[0].name = name)),
      'name',
      'experiments[0].variations[0].name',
    )
  })

  it.each(hostile)('refuses the continueFrom name %j', (name) => {
    expectRefused(
      withExperiment((e) => (e.continueFrom = name)),
      'name',
      'experiments[0].continueFrom',
    )
  })

  it('refuses a name that is not a string', () => {
    expectRefused(
      withExperiment((e) => (e.name = 5)),
      'name',
    )
    expectRefused(
      withExperiment((e) => (e.continueFrom = null)),
      'name',
    )
  })

  it('refuses the swap partner name when it breaks the grammar, and a missing one; accepts a partner not in the document', () => {
    const swap = (extra: Raw) =>
      withExperiment((e) =>
        e.history.push({ change: 'swap', at: '2026-03-02T09:00:00.000Z', revision: 1, ...extra }),
      )
    expectRefused(swap({ with: '../x' }), 'history', 'experiments[0].history[1].with')
    expectRefused(swap({}), 'history', 'experiments[0].history[1].with')
    // A well-formed partner name that is not in the document is fine: the partner may be deleted.
    expect(parseDocument(encode(JSON.stringify(swap({ with: 'other-1' })))).ok).toBe(true)
  })

  it('accepts a UUID and a 64-character name', () => {
    expect(
      parseDocument(
        encode(
          JSON.stringify(withExperiment((e) => (e.name = '123e4567-e89b-12d3-a456-426614174000'))),
        ),
      ).ok,
    ).toBe(true)
    expect(
      parseDocument(encode(JSON.stringify(withExperiment((e) => (e.name = 'x'.repeat(64)))))).ok,
    ).toBe(true)
  })
})

describe('label, unit and operator', () => {
  const controls: [string, string][] = [
    ['NUL', '\u0000'],
    ['TAB', '\t'],
    ['LF', '\n'],
    ['CR', '\r'],
    ['ESC', '\u001b'],
    ['DEL', '\u007f'],
    ['a C1 control', '\u0085'],
  ]

  it.each(controls)('refuses a label with %s', (_kind, control) => {
    expectRefused(
      withExperiment((e) => (e.label = `a${control}b`)),
      'label',
      'experiments[0].label',
    )
  })

  it('refuses a label that is not text and accepts any other Unicode text', () => {
    expectRefused(
      withExperiment((e) => (e.label = 5)),
      'label',
    )
    expect(
      parseDocument(encode(JSON.stringify(withExperiment((e) => (e.label = 'Test — 😀 clásico')))))
        .ok,
    ).toBe(true)
  })

  it.each(controls)('refuses a unit with %s', (_kind, control) => {
    expectRefused(
      withExperiment((e) => (e.unit = `a${control}b`)),
      'unit',
      'experiments[0].unit',
    )
  })

  it('refuses an empty or missing unit', () => {
    expectRefused(
      withExperiment((e) => (e.unit = '')),
      'unit',
    )
    expectRefused(
      withExperiment((e) => delete e.unit),
      'unit',
    )
  })

  it.each(controls)('refuses an operator with %s', (_kind, control) => {
    expectRefused(
      withExperiment((e) => (e.history[0].operator = `a${control}b`)),
      'operator',
      'experiments[0].history[0].operator',
    )
  })

  it('refuses an empty operator', () => {
    expectRefused(
      withExperiment((e) => (e.history[0].operator = '')),
      'operator',
    )
  })
})

describe('locale tags', () => {
  const withLocales = (locales: Raw) => withExperiment((e) => (e.control.locales = locales))

  it('accepts well-formed tags exactly as given and writes them back unchanged', () => {
    const raw = withLocales({ es: { a: 1 }, 'es-MX': { a: 2 }, 'zh-Hant-TW': { a: 3 } })
    const result = parseDocument(encode(JSON.stringify(raw)))
    expect(result.ok).toBe(true)
    if (result.ok) expect(decode(serializeDocument(result.document))).toBe(JSON.stringify(raw))
  })

  it('keeps the spelling of a tag that is not canonical', () => {
    const raw = withLocales({ 'es-mx': { a: 1 } })
    const result = parseDocument(encode(JSON.stringify(raw)))
    expect(result.ok && Object.keys(result.document.experiments[0]!.control.locales!)).toEqual([
      'es-mx',
    ])
  })

  it.each(['', 'es__MX', 'e', 'es-', '123', 'es MX'])('refuses the ill-formed tag %j', (tag) => {
    expectRefused(withLocales({ [tag]: {} }), 'locale', 'experiments[0].control.locales')
  })

  it('refuses ill-formed tags on a variation too', () => {
    expectRefused(
      withExperiment((e) => (e.variations[0].locales = { es__MX: {} })),
      'locale',
      'experiments[0].variations[0].locales',
    )
  })

  it('refuses two tags in one arm that canonicalize to the same tag', () => {
    expectRefused(
      withLocales({ 'es-mx': {}, 'es-MX': {} }),
      'locale',
      'experiments[0].control.locales',
    )
  })

  it('accepts the same tag in different arms', () => {
    const raw = withExperiment((e) => {
      e.control.locales = { 'es-MX': {} }
      e.variations[0].locales = { 'es-mx': {} }
    })
    expect(parseDocument(encode(JSON.stringify(raw))).ok).toBe(true)
  })

  it('refuses a stored tag of more than 35 characters, which may have at most 35 characters', () => {
    const tag = 'abc-Latn-x-aaaaaaaa-bbbbbbbb-ccccccc'
    expectRefused(withLocales({ [tag]: {} }), 'locale', 'experiments[0].control.locales')
  })

  it('refuses locales that is not an object, and an arm with no data', () => {
    expectRefused(withLocales([] as unknown as Raw), 'structure', 'experiments[0].control.locales')
    expectRefused(
      withExperiment((e) => delete e.control.data),
      'structure',
      'experiments[0].control.data',
    )
  })
})

describe('duplicates', () => {
  it('refuses two experiments with the same name', () => {
    const doc = baseDoc()
    doc.experiments.push(baseExperiment())
    expectRefused(doc, 'duplicateExperiment', 'experiments[1].name')
  })

  it('refuses two variations with the same name', () => {
    expectRefused(
      withExperiment((e) => e.variations.push({ name: 'slideshow', data: {} })),
      'duplicateArm',
    )
  })

  it('refuses a variation named like the control', () => {
    expectRefused(
      withExperiment((e) => (e.variations[0].name = 'control')),
      'duplicateArm',
    )
  })

  it('accepts the same arm names in different experiments', () => {
    const doc = baseDoc()
    doc.experiments.push(baseExperiment('other'))
    expect(parseDocument(encode(JSON.stringify(doc))).ok).toBe(true)
  })
})

describe('seed and algorithmVersion', () => {
  it.each([
    ['a string', '17'],
    ['a fraction', 1.5],
    ['a negative number', -1],
    ['one above 4,294,967,295', 4294967296],
    ['NaN', NaN],
    ['-0', -0],
    ['null', null],
  ])('refuses a seed that is %s', (_name, seed) => {
    const result = validateDocument(withExperiment((e) => (e.seed = seed)))
    expect(result.ok).toBe(false)
  })

  it.each(['17', 1.5, -1, 4294967296, null])('names the seed rule for %j', (seed) => {
    expectRefused(
      withExperiment((e) => (e.seed = seed)),
      'seed',
      'experiments[0].seed',
    )
  })

  it('refuses -0 written in the stored bytes, and coerces nothing', () => {
    const text = SPEC_EXAMPLE.replace('"seed":2903771455', '"seed":-0')
    expect(parseDocument(encode(text))).toMatchObject({
      ok: false,
      problem: {
        rule: 'seed',
        message: 'must be a whole number from 0 to 4294967295',
      },
    })
  })

  it('refuses a missing seed', () => {
    expectRefused(
      withExperiment((e) => delete e.seed),
      'seed',
    )
  })

  it.each([0, 1, 4294967295])('accepts the seed %d and keeps it as given', (seed) => {
    const result = validateDocument(withExperiment((e) => (e.seed = seed)))
    expect(result.ok && result.document.experiments[0]?.seed).toBe(seed)
  })

  it.each([0, 1, 99, -1, 1.5, '2', null])('refuses the algorithmVersion %j', (version) => {
    expectRefused(
      withExperiment((e) => (e.algorithmVersion = version)),
      'algorithmVersion',
      'experiments[0].algorithmVersion',
    )
  })

  it('refuses a missing algorithmVersion', () => {
    expectRefused(
      withExperiment((e) => delete e.algorithmVersion),
      'algorithmVersion',
    )
  })
})

describe('a document written by an earlier release', () => {
  it('is refused by its format version, saying to keep it and create or import again', () => {
    const result = parseDocument(encode('{"formatVersion":1,"experiments":[]}'))
    expect(result).toMatchObject({
      ok: false,
      problem: { rule: 'formatVersion', path: 'formatVersion' },
    })
    expect(!result.ok && result.problem.message).toBe(OLD_FORMAT_ADVICE)
  })

  it('is reported by its format even when the rest breaks this format', () => {
    const result = validateDocument({ formatVersion: 1, experiments: [{ name: 'x' }] })
    expect(!result.ok && result.problem.rule).toBe('formatVersion')
  })
})

describe('splits: one non-negative integer per arm, summing to 10,000', () => {
  const refusedSplits = (splits: unknown) =>
    expectRefused(
      withExperiment((e) => (e.splits = splits)),
      'splits',
      'experiments[0].splits',
    )

  it.each([
    ['one arm only', [10000]],
    ['empty', []],
    ['a sum below 10,000', [4999, 5000]],
    ['a sum above 10,000', [5001, 5000]],
    ['a negative count', [10001, -1]],
    ['a decimal count', [5000.5, 4999.5]],
    ['a string count', ['5000', 5000]],
    ['a null count', [null, 10000]],
    ['percentages instead of counts', [50, 50]],
    ['a count above the safe integers', [2 ** 60, -(2 ** 60) + 10000]],
  ])('refuses splits that are %s', (_label, splits) => {
    refusedSplits(splits)
  })

  it('refuses splits that are not an array', () => {
    for (const splits of [5000, { 0: 5000, 1: 5000 }, undefined]) {
      expectRefused(
        withExperiment((e) => (e.splits = splits)),
        'structure',
        'experiments[0].splits',
      )
    }
  })

  it('refuses a count for each of three arms when the experiment has two', () => {
    refusedSplits([3000, 3000, 4000])
  })

  it('accepts three arms with three counts and a 0% arm', () => {
    const raw = withExperiment((e) => {
      e.splits = [0, 3300, 6700]
      e.variations.push({ name: 'third', data: {} })
    })
    expect(parseDocument(encode(JSON.stringify(raw))).ok).toBe(true)
  })

  it('refuses invalid splits on write as INVALID_SPLIT_TABLE and names no value', () => {
    const doc = parseDocument(encode(JSON.stringify(baseDoc())))
    if (!doc.ok) throw new Error('expected ok')
    const bad = {
      ...doc.document,
      experiments: [{ ...doc.document.experiments[0]!, splits: [4000, 4000] }],
    }
    expect(() => serializeDocument(bad)).toThrow(
      expect.objectContaining({ code: 'INVALID_SPLIT_TABLE' }) as Error,
    )
  })
})

describe('history entries: shape only', () => {
  const entry = (patch: Raw) =>
    withExperiment(
      (e) =>
        (e.history = [{ change: 'create', at: '2026-03-01T10:00:00.000Z', revision: 1, ...patch }]),
    )

  const CREATED = { change: 'create', at: '2026-03-01T10:00:00.000Z', revision: 1 }
  const at = (n: number) => `2026-03-0${n}T10:00:00.000Z`
  const LEADING: Record<string, Raw[]> = {
    activate: [CREATED, { change: 'activate', at: at(2), revision: 1 }],
    deactivate: [
      CREATED,
      { change: 'activate', at: at(2), revision: 1 },
      { change: 'deactivate', at: at(3), revision: 1 },
    ],
    update: [CREATED, { change: 'update', at: at(2), revision: 2 }],
    label: [CREATED, { change: 'label', at: at(2), revision: 1 }],
    archive: [CREATED, { change: 'archive', at: at(2), revision: 1 }],
    unarchive: [
      CREATED,
      { change: 'archive', at: at(2), revision: 1 },
      { change: 'unarchive', at: at(3), revision: 1 },
    ],
  }

  it.each(Object.keys(LEADING))('accepts the change %s in a history that replays', (change) => {
    const raw = withExperiment((e) => (e.history = LEADING[change]))
    expect(parseDocument(encode(JSON.stringify(raw))).ok).toBe(true)
  })

  it('accepts a swap that has its mirror on the partner, and one whose mirror is missing', () => {
    expect(parseDocument(encode(JSON.stringify(swapDoc()))).ok).toBe(true)
    const lone = swapDoc()
    lone.experiments[1].history.pop()
    expect(parseDocument(encode(JSON.stringify(lone))).ok).toBe(true)
  })

  it('refuses swap entries that would leave two experiments live, by the one-live rule', () => {
    const doc = swapDoc()
    doc.experiments[0].history.splice(1, 2)
    doc.experiments[0].history.push({
      change: 'swap',
      at: '2026-03-03T09:00:00.000Z',
      revision: 1,
      with: 'other',
      operator: 'sk',
    })
    expectRefused(doc, 'liveExperiments', 'experiments[1]')
  })

  it.each(['', 'delete', 'CREATE', 5, null])('refuses the change %j', (change) => {
    expectRefused(entry({ change }), 'history', 'experiments[0].history[0].change')
  })

  it.each([
    '2026-03-01',
    '2026-03-01T10:00:00Z',
    '2026-03-01T10:00:00.00Z',
    '2026-03-01T10:00:00.000+00:00',
    '2026-03-01T10:00:00.000',
    '2026-13-01T10:00:00.000Z',
    '2026-02-30T10:00:00.000Z',
    '2026-03-01T24:00:00.000Z',
    '2026-03-01T10:60:00.000Z',
    '2026-03-01T10:00:60.000Z',
    '2025-02-29T10:00:00.000Z',
    '2026-03-01 10:00:00.000Z',
    'yesterday',
    '',
    5,
    null,
  ])('refuses the time %j', (at) => {
    expectRefused(entry({ at }), 'history', 'experiments[0].history[0].at')
  })

  it('accepts the last day of a leap February and of each month end', () => {
    for (const at of [
      '2024-02-29T00:00:00.000Z',
      '2000-02-29T23:59:59.999Z',
      '2026-12-31T23:59:59.999Z',
      '2026-04-30T00:00:00.000Z',
    ]) {
      expect(parseDocument(encode(JSON.stringify(entry({ at })))).ok).toBe(true)
    }
    expect(
      parseDocument(encode(JSON.stringify(entry({ at: '2026-01-31T00:00:00.000Z' })))).ok,
    ).toBe(true)
    expectRefused(entry({ at: '2026-01-32T00:00:00.000Z' }), 'history')
    expectRefused(entry({ at: '2026-04-31T00:00:00.000Z' }), 'history')
    expectRefused(entry({ at: '1900-02-29T00:00:00.000Z' }), 'history')
    expectRefused(entry({ at: '2026-01-00T00:00:00.000Z' }), 'history')
  })

  it('refuses a missing time', () => {
    expectRefused(entry({ at: undefined }), 'history', 'experiments[0].history[0].at')
  })

  it.each([0, -1, 1.5, '1', null, 2 ** 53])('refuses the revision %j', (revision) => {
    expectRefused(entry({ revision }), 'history', 'experiments[0].history[0].revision')
  })

  it('refuses a missing revision', () => {
    expectRefused(entry({ revision: undefined }), 'history', 'experiments[0].history[0].revision')
  })

  it('refuses with on any change but a swap', () => {
    expectRefused(
      entry({ change: 'activate', with: 'other' }),
      'history',
      'experiments[0].history[0].with',
    )
  })

  it('refuses an entry that is not an object, and a history that is not an array', () => {
    expectRefused(
      withExperiment((e) => (e.history = [5])),
      'structure',
      'experiments[0].history[0]',
    )
    expectRefused(
      withExperiment((e) => (e.history = {})),
      'structure',
      'experiments[0].history',
    )
  })
})

describe('the rules that need a replay of the history', () => {
  const activated = (e: Raw) =>
    e.history.push({ change: 'activate', at: '2026-03-02T09:00:00.000Z', revision: 1 })

  it('refuses a history that does not replay: a first entry that is not a create', () => {
    expectRefused(
      withExperiment(
        (e) => (e.history = [{ change: 'archive', at: '2026-03-01T10:00:00.000Z', revision: 1 }]),
      ),
      'history',
      'experiments[0].history[0].change',
    )
  })

  it('refuses a history that does not replay: an empty history', () => {
    expectRefused(
      withExperiment((e) => (e.history = [])),
      'history',
      'experiments[0].history',
    )
  })

  it('refuses a history that does not replay: a transition the figure does not allow', () => {
    expectRefused(
      withExperiment((e) => {
        activated(e)
        activated(e)
      }),
      'history',
      'experiments[0].history[2].change',
    )
  })

  it('refuses a history that does not replay, naming the experiment it is in', () => {
    const doc = baseDoc()
    const second = baseExperiment('second')
    second.history[0].revision = 4
    doc.experiments.push(second)
    expectRefused(doc, 'history', 'experiments[1].history[0].revision')
  })

  it('refuses more than one live experiment', () => {
    const doc = baseDoc()
    const second = baseExperiment('second')
    for (const e of [doc.experiments[0], second]) activated(e)
    doc.experiments.push(second)
    expectRefused(doc, 'liveExperiments', 'experiments[1]')
  })

  it('accepts two experiments when only one is live', () => {
    const doc = baseDoc()
    activated(doc.experiments[0])
    doc.experiments.push(baseExperiment('second'))
    expect(parseDocument(encode(JSON.stringify(doc))).ok).toBe(true)
  })

  it('refuses a live experiment whose arms do not cover the same locales', () => {
    const doc = withExperiment((e) => {
      activated(e)
      e.control.locales = { es: {} }
    })
    expectRefused(doc, 'liveLocales', 'experiments[0]')
  })

  it('accepts a draft or stopped experiment whose arms do not cover the same locales', () => {
    const draft = withExperiment((e) => (e.control.locales = { es: {} }))
    expect(parseDocument(encode(JSON.stringify(draft))).ok).toBe(true)
  })

  it('accepts live arms that cover the same locales in different spellings', () => {
    const doc = withExperiment((e) => {
      activated(e)
      e.control.locales = { 'es-mx': {} }
      e.variations[0].locales = { 'es-MX': {} }
    })
    expect(parseDocument(encode(JSON.stringify(doc))).ok).toBe(true)
  })

  it('reports each rule on write with its code, and a history defect as a RangeError', () => {
    const two = baseDoc()
    const second = baseExperiment('second')
    for (const e of [two.experiments[0], second]) activated(e)
    two.experiments.push(second)
    expect(() => serializeDocument(two as unknown as StoredDocument)).toThrow(
      expect.objectContaining({ code: 'ANOTHER_EXPERIMENT_LIVE' }),
    )
    const locales = withExperiment((e) => {
      activated(e)
      e.control.locales = { es: {} }
    })
    expect(() => serializeDocument(locales as unknown as StoredDocument)).toThrow(
      expect.objectContaining({ code: 'LOCALES_INCOMPLETE' }),
    )
    const broken = withExperiment((e) => (e.history = []))
    expect(() => serializeDocument(broken as unknown as StoredDocument)).toThrow(RangeError)
  })
})

describe('mergedSize: the payload values across locales, summed over every arm a server keeps', () => {
  /** `keys` payload values per arm and `locales` non-empty overlays per arm, on the two arms. */
  const sized = (keys: number, locales: number, overlay: Raw = { k0: 2 }): Raw =>
    shaped(
      Object.fromEntries(Array.from({ length: keys }, (_, i) => [`k${i}`, 1])),
      locales,
      overlay,
    )

  /** The same `data` and the same `locales` overlays on both arms. */
  const shaped = (data: unknown, locales: number, overlay: Raw): Raw =>
    withExperiment((experiment) => {
      const tags = Object.fromEntries(
        Array.from({ length: locales }, (_, i) => [`en-x-${i}`, overlay]),
      )
      const arms = [experiment.control, ...(experiment.variations as Raw[])] as Raw[]
      for (const arm of arms) Object.assign(arm, { data, locales: tags })
    })

  const zeros = (length: number): number[] => Array.from({ length }, () => 0)

  it('accepts exactly 500,000 and refuses one overlay more, with both numbers', () => {
    expect(validateDocument(sized(1000, 250)).ok).toBe(true)
    expect(problemOf(sized(1000, 251))).toEqual({
      rule: 'mergedSize',
      path: '',
      message: expect.stringContaining('502000 payload values, over the limit of 500000'),
      writeMessage: expect.any(String),
    })
    // Archived experiments are not counted, so that frees room too.
    // A stored document can only be read with a higher limit; a refused write has more ways out.
    const { message, writeMessage } = problemOf(sized(1000, 251))
    expect(message).toMatch(/limit of 500000: raise maxLocaleValues in code on every server/)
    expect(message).not.toMatch(/archive|fewer locales/)
    expect(writeMessage).toMatch(
      /use fewer locales or smaller payloads, archive old experiments, or raise maxLocaleValues/,
    )
  })

  it('refuses one value over the default of 500,000', () => {
    const values = (count: number): Raw =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 1]))
    const overlays = (count: number): Raw =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`en-x-${i}`, { k0: 2 }]))
    // 1,000 values in 250 locales, then 2,809 values in 89: 250,000 + 250,001.
    const over = withExperiment((experiment) => {
      Object.assign(experiment.control, { data: values(1000), locales: overlays(250) })
      Object.assign((experiment.variations as Raw[])[0]!, {
        data: values(2809),
        locales: overlays(89),
      })
    })
    expect(problemOf(over).message).toContain('500001 payload values, over the limit of 500000')
  })

  it('holds a document to the maxLocaleValues given, on read and on write, and names it', () => {
    const raised = sized(1000, 251)
    const bytes = new TextEncoder().encode(JSON.stringify(raised))
    expect(parseDocument(bytes, { maxLocaleValues: 502_000 }).ok).toBe(true)
    expect(serializeDocument(raised as never, { maxLocaleValues: 502_000 }).length).toBeGreaterThan(
      0,
    )
    const lowered = sized(10, 3)
    expect(validateDocument(lowered, { maxLocaleValues: 60 }).ok).toBe(true)
    const refused = validateDocument(lowered, { maxLocaleValues: 59 })
    expect(refused).toMatchObject({ ok: false, problem: { rule: 'mergedSize' } })
    expect(!refused.ok && refused.problem.message).toContain(
      '60 payload values, over the limit of 59:',
    )
    expect(() => serializeDocument(lowered as never, { maxLocaleValues: 59 })).toThrow(
      expect.objectContaining({ code: 'DOCUMENT_TOO_LARGE' }),
    )
  })

  it('refuses a maxLocaleValues that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, '5', Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => parseDocument(encode('{}'), { maxLocaleValues: bad as number })).toThrow(
        new RangeError('maxLocaleValues must be a positive integer'),
      )
    }
  })

  it('counts array elements, on read and on write', () => {
    const long = shaped({ a: zeros(80_000), b: 0 }, 16_000, { b: 1 })
    const bytes = new TextEncoder().encode(JSON.stringify(long))
    expect(bytes.byteLength).toBeLessThan(DEFAULT_MAX_DOCUMENT_BYTES)
    expect(parseDocument(bytes)).toMatchObject({ ok: false, problem: { rule: 'mergedSize' } })
    expect(() => serializeDocument(long as never)).toThrow(
      expect.objectContaining({ code: 'DOCUMENT_TOO_LARGE' }),
    )
  })

  it.each([
    ['arrays inside objects inside arrays', { a: [{ b: zeros(1000) }] }],
    ['arrays inside arrays', [[zeros(1000)]]],
    ['objects inside objects', { a: { b: Object.fromEntries(zeros(1000).map((v, i) => [i, v])) } }],
  ])('counts values at any depth: %s', (_, data) => {
    expect(problemOf(shaped(data, 251, { k: 1 })).rule).toBe('mergedSize')
  })

  it('accepts 5 arms of 400 values translated in full into 60 locales', () => {
    const full = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`k${i.toString(36)}`, 1]),
    )
    const locales = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`en-x-${i}`, full]))
    const many = withExperiment((experiment) => {
      const arm = (name: string): Raw => ({ name, data: full, locales })
      experiment.control = arm('control')
      experiment.variations = ['b', 'c', 'd', 'e'].map(arm)
      experiment.splits = [2000, 2000, 2000, 2000, 2000]
    })
    const bytes = new TextEncoder().encode(JSON.stringify(many))
    expect(parseDocument(bytes)).toMatchObject({ ok: true })
  })

  it('does not count an overlay with no keys: it copies nothing', () => {
    expect(validateDocument(sized(3000, 3000, {})).ok).toBe(true)
  })

  it('does not count an archived experiment: a server does not keep it', () => {
    const doc = sized(1000, 251)
    const [experiment] = doc.experiments as Raw[]
    experiment!.history = [
      { change: 'create', at: '2026-01-01T00:00:00.000Z', revision: 1 },
      { change: 'archive', at: '2026-01-02T00:00:00.000Z', revision: 1 },
    ]
    expect(validateDocument(doc).ok).toBe(true)
  })

  it('refuses it on write as DOCUMENT_TOO_LARGE', () => {
    expect(() => serializeDocument(sized(1000, 251) as never)).toThrow(
      expect.objectContaining({ code: 'DOCUMENT_TOO_LARGE' }),
    )
  })
})

describe('structure', () => {
  it('refuses an experiment, control or variation that is not an object', () => {
    expectRefused({ formatVersion: 2, experiments: [5] }, 'structure', 'experiments[0]')
    expectRefused(
      withExperiment((e) => (e.control = [])),
      'structure',
      'experiments[0].control',
    )
    expectRefused(
      withExperiment((e) => (e.variations = [null])),
      'structure',
      'experiments[0].variations[0]',
    )
    expectRefused(
      withExperiment((e) => (e.variations = 'x')),
      'structure',
      'experiments[0].variations',
    )
  })
})

describe('problems and errors never carry a payload', () => {
  const planted = (): Raw =>
    withExperiment((e) => {
      e.label = `${MARKER}\u0000`
      e.unit = `${MARKER}\n`
      e.control.data = { [MARKER]: MARKER, nested: [MARKER] }
      e.control.locales = { [`${MARKER}_`]: { v: MARKER } }
      e.variations[0].data = { __proto__x: MARKER }
      e.history[0].operator = `${MARKER}\t`
    })

  const cases: [string, (raw: Raw) => void][] = [
    ['an invalid label', () => {}],
    ['a bad name', (raw) => (raw.experiments[0].name = MARKER)],
    ['a bad seed', (raw) => (raw.experiments[0].seed = MARKER)],
    ['a bad split', (raw) => (raw.experiments[0].splits = [MARKER, 1])],
    ['a bad time', (raw) => (raw.experiments[0].history[0].at = MARKER)],
    ['a bad change', (raw) => (raw.experiments[0].history[0].change = MARKER)],
    ['a bad version', (raw) => (raw.formatVersion = MARKER)],
    ['a bad continueFrom', (raw) => (raw.experiments[0].continueFrom = MARKER)],
  ]

  it.each(cases)('read: %s', (_label, change) => {
    const raw = planted()
    change(raw)
    const found = problemOf(raw)
    expect(JSON.stringify(found)).not.toContain(MARKER)
  })

  it('read: a forbidden key under a planted key name', () => {
    const raw = baseDoc()
    raw.experiments[0].control.data = JSON.parse(`{"${MARKER}":{"${MARKER}":{"__proto__":1}}}`)
    const found = problemOf(raw)
    expect(found.rule).toBe('forbiddenKey')
    expect(JSON.stringify(found)).not.toContain(MARKER)
  })

  it('read: a locale tag and a duplicate arm made of the marker', () => {
    expect(
      JSON.stringify(problemOf(withExperiment((e) => (e.control.locales = { [MARKER]: {} })))),
    ).not.toContain(MARKER)
    expect(
      JSON.stringify(problemOf(withExperiment((e) => (e.variations[0].name = e.control.name)))),
    ).not.toContain(MARKER)
  })

  it('write: every refusal message is free of the marker', () => {
    const messages: string[] = []
    for (const [, change] of cases) {
      const raw = planted()
      change(raw)
      try {
        serializeDocument(raw as unknown as StoredDocument)
      } catch (error) {
        messages.push(String((error as Error).message))
      }
    }
    expect(messages.length).toBe(cases.length)
    expect(messages.join('\n')).not.toContain(MARKER)
  })

  it('write: the size error is free of the marker', () => {
    const raw = baseDoc()
    raw.experiments[0].control.data = { [MARKER]: MARKER }
    const parsed = parseDocument(encode(JSON.stringify(raw)))
    if (!parsed.ok) throw new Error('expected ok')
    expect(() => serializeDocument(parsed.document, { maxDocumentBytes: 100 })).toThrow(
      /DOCUMENT_TOO_LARGE|bytes/,
    )
    try {
      serializeDocument(parsed.document, { maxDocumentBytes: 100 })
    } catch (error) {
      expect((error as Error).message).not.toContain(MARKER)
    }
  })

  it('read: a size problem is free of the marker', () => {
    const big = encode(JSON.stringify({ [MARKER]: MARKER }))
    const result = parseDocument(big, { maxDocumentBytes: 5 })
    expect(JSON.stringify(result)).not.toContain(MARKER)
  })
})

describe('serializeDocument: the exact bytes', () => {
  it('writes the documented example as the one compact line it is stored as', () => {
    const result = parseDocument(encode(SPEC_EXAMPLE))
    if (!result.ok) throw new Error('expected ok')
    expect(decode(serializeDocument(result.document))).toBe(SPEC_EXAMPLE)
  })

  it('writes fields in the format order whatever order the input has, and leaves out absent optional fields', () => {
    const scrambled = {
      experiments: [
        {
          history: [
            { operator: 'sk', revision: 1, at: '2026-03-01T10:00:00.000Z', change: 'create' },
          ],
          variations: [{ data: { b: 1, a: 2 }, name: 'v' }],
          control: { data: 1, name: 'c' },
          splits: [1, 9999],
          algorithmVersion: 2,
          seed: 2903771455,
          unit: 'user',
          name: 'e',
        },
      ],
      formatVersion: 2,
    }
    const text = decode(serializeDocument(scrambled as unknown as StoredDocument))
    expect(text).toBe(
      '{"formatVersion":2,"experiments":[{"name":"e","unit":"user","seed":2903771455,"algorithmVersion":2,"splits":[1,9999],"control":{"name":"c","data":1},"variations":[{"name":"v","data":{"b":1,"a":2}}],"history":[{"change":"create","at":"2026-03-01T10:00:00.000Z","revision":1,"operator":"sk"}]}]}',
    )
    expect(text).not.toContain('null')
  })

  it('writes a swap entry in the order change, at, revision, with, operator', () => {
    const scrambled = swapDoc()
    scrambled.experiments[0].history[2] = {
      operator: 'sk',
      with: 'other',
      revision: 1,
      at: '2026-03-03T09:00:00.000Z',
      change: 'swap',
    }
    const text = decode(serializeDocument(scrambled as unknown as StoredDocument))
    expect(text).toContain(
      '{"change":"swap","at":"2026-03-03T09:00:00.000Z","revision":1,"with":"other","operator":"sk"}',
    )
  })

  it('refuses to write a document a read would refuse, for each caller-facing code', () => {
    const code = (raw: Raw) => {
      try {
        serializeDocument(raw as unknown as StoredDocument)
      } catch (error) {
        return (error as ValidationError).code
      }
      return undefined
    }
    expect(code(withExperiment((e) => (e.name = '../x')))).toBe('INVALID_NAME')
    expect(code(withExperiment((e) => (e.label = '\u0000')))).toBe('INVALID_NAME')
    expect(code(withExperiment((e) => (e.control.locales = { es__MX: {} })))).toBe('INVALID_NAME')
    expect(code(withExperiment((e) => (e.control.data = () => 1)))).toBe('INVALID_PAYLOAD')
    expect(code(withExperiment((e) => (e.splits = [1, 2])))).toBe('INVALID_SPLIT_TABLE')
    const dup = baseDoc()
    dup.experiments.push(baseExperiment())
    expect(code(dup)).toBe('EXPERIMENT_EXISTS')
  })

  it('throws a RangeError, a defect and not a caller error, for a seed or a history entry that is wrong', () => {
    expect(() =>
      serializeDocument(withExperiment((e) => (e.seed = -1)) as unknown as StoredDocument),
    ).toThrow(RangeError)
    expect(() =>
      serializeDocument(
        withExperiment((e) => (e.history[0].revision = 0)) as unknown as StoredDocument,
      ),
    ).toThrow(RangeError)
  })

  it('does not change the document it is given', () => {
    const raw = baseDoc()
    const before = JSON.stringify(raw)
    serializeDocument(raw as unknown as StoredDocument)
    expect(JSON.stringify(raw)).toBe(before)
  })
})

describe('a byte-stable round trip', () => {
  const fixtures: [string, string][] = [
    ['the documented example', SPEC_EXAMPLE],
    ['no experiments', '{"formatVersion":2,"experiments":[]}'],
    [
      'integer-like keys in payloads and overlays',
      JSON.stringify(
        withExperiment((e) => {
          e.control.data = JSON.parse('{"b":1,"10":2,"2":3,"a":{"7":1,"3":2,"x":3}}')
          e.control.locales = { es: JSON.parse('{"z":1,"5":2,"1":3}') }
          e.variations[0].data = [JSON.parse('{"9":1,"1":2}')]
        }),
      ),
    ],
    [
      'three arms, every optional field, unicode and escapes',
      JSON.stringify(
        withExperiment((e) => {
          // Rebuilt in the format's field order, so the text is already canonical.
          const { name, history, ...rest } = e
          for (const key of Object.keys(e)) delete e[key]
          Object.assign(e, {
            name,
            label: 'Test — 😀 "quoted" \\ back',
            ...rest,
            continueFrom: 'previous',
            history,
          })
          e.splits = [3300, 3300, 3400]
          e.variations.push({
            name: 'third',
            data: { text: 'é  "\\/', n: [0, -1.5, 1e21, 1e-7, true, false, null] },
          })
          e.history.push(
            { change: 'update', at: '2026-03-03T00:00:00.001Z', revision: 2, operator: 'sk' },
            { change: 'label', at: '2026-03-03T00:00:00.001Z', revision: 2 },
            { change: 'archive', at: '2026-03-04T23:59:59.999Z', revision: 2 },
          )
        }),
      ),
    ],
    [
      'two experiments and a 0% arm',
      JSON.stringify({
        formatVersion: 2,
        experiments: [baseExperiment('a'), { ...baseExperiment('b'), splits: [0, 10000] }],
      }),
    ],
  ]

  it.each(fixtures)('is the identity: %s', (_label, text) => {
    const bytes = encode(text)
    const result = parseDocument(bytes)
    if (!result.ok) throw new Error(`fixture refused: ${JSON.stringify(result.problem)}`)
    const again = serializeDocument(result.document)
    expect(decode(again)).toBe(text)
    expect(Buffer.from(again).equals(Buffer.from(bytes))).toBe(true)
  })

  it('is stable after a second round', () => {
    const first = parseDocument(encode(fixtures[2]![1]))
    if (!first.ok) throw new Error('expected ok')
    const once = serializeDocument(first.document)
    const second = parseDocument(once)
    if (!second.ok) throw new Error('expected ok')
    expect(Buffer.from(serializeDocument(second.document)).equals(Buffer.from(once))).toBe(true)
  })
})

describe('property: serialize after parse is the identity on valid documents', () => {
  const name = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,15}$/)
  const text = fc
    .string({ unit: 'grapheme', maxLength: 12 })
    .filter((s) => isTextWithoutControls(s))
  const json: fc.Arbitrary<unknown> = fc
    .jsonValue({ maxDepth: 3 })
    .filter((value) => !JSON.stringify(value).includes('"__proto__"'))
  const objectJson = fc.dictionary(
    fc
      .string({ maxLength: 6 })
      .filter((k) => !['__proto__', 'constructor', 'prototype'].includes(k)),
    fc.jsonValue({ maxDepth: 2 }),
    { maxKeys: 4 },
  )
  const at = fc
    .date({
      min: new Date('2000-01-01T00:00:00.000Z'),
      max: new Date('2100-01-01T00:00:00.000Z'),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString())
  const createEntry = fc.record(
    {
      change: fc.constant('create'),
      at,
      revision: fc.constant(1),
      operator: text.filter((s) => s.length > 0),
    },
    { requiredKeys: ['change', 'at', 'revision'] },
  )
  const arm = (armName: string) =>
    fc.record(
      {
        name: fc.constant(armName),
        data: json,
        locales: fc.dictionary(
          fc.constantFrom('es', 'es-MX', 'fr', 'pt-BR', 'zh-Hant'),
          objectJson,
          { maxKeys: 3 },
        ),
      },
      { requiredKeys: ['name', 'data'] },
    )
  const experiment = (expName: string) =>
    fc
      .tuple(
        fc.integer({ min: 0, max: 2 }),
        fc.record(
          {
            label: text,
            unit: text.filter((s) => s.length > 0),
            seed: fc.integer({ min: 0, max: 4294967295 }),
            continueFrom: name,
            history: createEntry.map((first) => [first]),
          },
          { requiredKeys: ['unit', 'seed', 'history'] },
        ),
        fc.array(fc.integer({ min: 0, max: 10_000 }), { minLength: 3, maxLength: 3 }),
      )
      .chain(([extraArms, fields, cuts]) => {
        const arms = 2 + extraArms
        const sorted = [...cuts.slice(0, arms - 1)].sort((x, y) => x - y)
        const splits = sorted
          .map((cut, i) => cut - (sorted[i - 1] ?? 0))
          .concat(10_000 - (sorted[arms - 2] ?? 0))
        return fc
          .tuple(
            arm('control'),
            fc.tuple(...Array.from({ length: arms - 1 }, (_, i) => arm(`v${i}`))),
          )
          .map(([control, variations]) => ({
            name: expName,
            ...fields,
            algorithmVersion: 2,
            splits,
            control,
            variations,
          }))
      })
  const document = fc
    .integer({ min: 0, max: 3 })
    .chain((count) =>
      fc
        .tuple(...Array.from({ length: count }, (_, i) => experiment(`e${i}`)))
        .map((experiments) => ({ formatVersion: 2, experiments })),
    )

  // A fixed-seed property whose duration depends on the machine load: it carries an explicit timeout.
  it('holds on generated documents (fixed seed)', () => {
    fc.assert(
      fc.property(document, (raw) => {
        const first = serializeDocument(raw as unknown as StoredDocument, {
          maxDocumentBytes: 10_000_000,
        })
        const parsed = parseDocument(first, { maxDocumentBytes: 10_000_000 })
        if (!parsed.ok)
          throw new Error(`generated document refused: ${JSON.stringify(parsed.problem)}`)
        const second = serializeDocument(parsed.document, { maxDocumentBytes: 10_000_000 })
        return Buffer.from(first).equals(Buffer.from(second))
      }),
      { seed: 20261126, numRuns: 300 },
    )
  }, 30_000)
})
