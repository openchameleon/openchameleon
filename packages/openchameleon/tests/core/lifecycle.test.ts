import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseDocument, serializeDocument } from '@/core/document.js'
import type { StoredArm, StoredDocument } from '@/core/document.js'
import { ChameleonError, NotFoundError } from '@/core/errors.js'
import type { ErrorCode } from '@/core/errors.js'
import type { ExperimentState } from '@/core/history.js'
import {
  activateExperiment,
  archiveExperiment,
  createExperiment,
  deactivateExperiment,
  deleteExperiment,
  EMPTY_DOCUMENT,
  jsonEqual,
  swapExperiment,
  unarchiveExperiment,
  updateExperiment,
  viewOf,
} from '@/core/lifecycle.js'
import type { CreateInput } from '@/core/lifecycle.js'

const SEED = 2903771455
let clock = 0
/** A strictly later time on every call, so histories are always in order. */
const meta = (operator?: string) => {
  clock += 1
  const at = new Date(Date.UTC(2026, 2, 1) + clock * 1000).toISOString()
  return operator === undefined ? { at } : { at, operator }
}

const arm = (name: string, data: unknown, locales?: Record<string, unknown>): StoredArm =>
  ({ name, data, ...(locales === undefined ? {} : { locales }) }) as StoredArm

function input(name: string, extra: Partial<CreateInput> = {}): CreateInput {
  return {
    name,
    seed: SEED,
    control: arm('control', { layout: 'classic', n: 1 }),
    variations: [arm('slideshow', { layout: 'slideshow', n: 1 })],
    splits: [50, 50],
    ...extra,
  }
}

/** An input with neither seed nor splits, as a continuing experiment is created. */
function unseeded(name: string): CreateInput {
  const full = input(name)
  return { name: full.name, control: full.control, variations: full.variations }
}

const made = (name = 'paywall-2026', extra: Partial<CreateInput> = {}): StoredDocument =>
  createExperiment(EMPTY_DOCUMENT, input(name, extra), meta())

const live = (name = 'paywall-2026'): StoredDocument => activateExperiment(made(name), name, meta())
const stopped = (name = 'paywall-2026'): StoredDocument =>
  deactivateExperiment(live(name), name, meta())
const archived = (name = 'paywall-2026'): StoredDocument =>
  archiveExperiment(stopped(name), name, meta())

function stateOf(document: StoredDocument, name = 'paywall-2026'): ExperimentState {
  return viewOf(document.experiments.find((e) => e.name === name)!).state
}

function codeOf(run: () => unknown): ErrorCode {
  try {
    run()
  } catch (error) {
    if (error instanceof ChameleonError) return error.code
    throw error
  }
  throw new Error('expected a refusal')
}

/** The document with one experiment's counts replaced, as an import writes them. */
function withCounts(document: StoredDocument, counts: readonly number[]): StoredDocument {
  const text = JSON.parse(new TextDecoder().decode(serializeDocument(document))) as {
    experiments: { splits: readonly number[] }[]
  }
  text.experiments[0]!.splits = counts
  const parsed = parseDocument(new TextEncoder().encode(JSON.stringify(text)))
  if (!parsed.ok) throw new Error('the document should be valid')
  return parsed.document
}

describe('updateExperiment, given back the splits a result shows', () => {
  const imported = withCounts(live('paywall-2026'), [5001, 4999])
  const continued = createExperiment(
    imported,
    { ...unseeded('next'), continueFrom: 'paywall-2026' },
    meta(),
  )
  it.each([
    ['a live experiment', imported, 'paywall-2026'],
    ['a draft made with continueFrom', continued, 'next'],
  ])('%s with counts finer than percentages keeps them', (_, document, name) => {
    const splits = [50.01, 49.99]
    expect(updateExperiment(document, name, { splits }, meta())).toBe(document)
    const control = arm('control', { layout: 'classic', n: 2 })
    const fixed = updateExperiment(document, name, { splits, control }, meta())
    const after = fixed.experiments.find((e) => e.name === name)!
    expect(after.splits).toEqual([5001, 4999])
    expect(after.control.data).toEqual({ layout: 'classic', n: 2 })
    expect(codeOf(() => updateExperiment(document, name, { splits: [50, 50] }, meta()))).toBe(
      'LIVE_CHANGE_REFUSED',
    )
  })

  it('a live experiment with a 0% arm refuses a table that leaves the arm out', () => {
    const document = activateExperiment(
      made('three', {
        variations: [arm('b', { layout: 'b', n: 1 }), arm('c', { layout: 'c', n: 1 })],
        splits: [50, 50, 0],
      }),
      'three',
      meta(),
    )
    expect(codeOf(() => updateExperiment(document, 'three', { splits: [50, 50] }, meta()))).toBe(
      'LIVE_CHANGE_REFUSED',
    )
  })
})

describe('viewOf', () => {
  it('throws a RangeError, a library defect, for a stored experiment whose history does not replay', () => {
    const broken = { ...made().experiments[0]!, history: [] }
    expect(() => viewOf(broken)).toThrow(RangeError)
  })
})

describe('createExperiment', () => {
  it('adds a draft at revision 1 with its fields, a user unit by default and one create entry', () => {
    const doc = made('paywall-2026', { label: 'Paywall' })
    const exp = doc.experiments[0]!
    expect(exp).toMatchObject({
      name: 'paywall-2026',
      label: 'Paywall',
      unit: 'user',
      seed: SEED,
      algorithmVersion: 2,
      splits: [5000, 5000],
    })
    expect(exp.history).toHaveLength(1)
    expect(viewOf(exp)).toMatchObject({ state: 'draft', revision: 1 })
  })

  it('takes the unit and operator it is given', () => {
    const doc = createExperiment(EMPTY_DOCUMENT, input('a', { unit: 'account' }), meta('sk'))
    expect(doc.experiments[0]).toMatchObject({ unit: 'account' })
    expect(doc.experiments[0]!.history[0]!.operator).toBe('sk')
  })

  it('returns a new frozen document and leaves the input alone', () => {
    const before = made('a')
    const after = createExperiment(before, input('b'), meta())
    expect(before.experiments).toHaveLength(1)
    expect(after.experiments.map((e) => e.name)).toEqual(['a', 'b'])
    expect(Object.isFrozen(after)).toBe(true)
    expect(Object.isFrozen(after.experiments[1])).toBe(true)
  })

  it('refuses a name already used, in any state, with EXPERIMENT_EXISTS', () => {
    expect(codeOf(() => createExperiment(archived(), input('paywall-2026'), meta()))).toBe(
      'EXPERIMENT_EXISTS',
    )
  })

  it('refuses arms that do not cover the same locales with LOCALES_INCOMPLETE', () => {
    const run = () =>
      made('a', { control: arm('control', {}, { es: {} }), variations: [arm('v', {})] })
    expect(codeOf(run)).toBe('LOCALES_INCOMPLETE')
  })

  it('refuses a bad split table with INVALID_SPLIT_TABLE', () => {
    expect(codeOf(() => made('a', { splits: [60, 60] }))).toBe('INVALID_SPLIT_TABLE')
  })

  it('refuses a bad name with INVALID_NAME', () => {
    expect(codeOf(() => made('Bad Name'))).toBe('INVALID_NAME')
  })

  it('refuses a forbidden key in a payload with INVALID_PAYLOAD', () => {
    const data = JSON.parse('{"__proto__":{"x":1}}')
    expect(codeOf(() => made('a', { control: arm('control', data) }))).toBe('INVALID_PAYLOAD')
  })
})

describe('activateExperiment', () => {
  it('makes a draft live and a stopped experiment live again', () => {
    expect(stateOf(live())).toBe('live')
    expect(stateOf(activateExperiment(stopped(), 'paywall-2026', meta()))).toBe('live')
  })

  it('records the revision it applied to', () => {
    const doc = activateExperiment(
      updateExperiment(made(), 'paywall-2026', { control: arm('control', { n: 2 }) }, meta()),
      'paywall-2026',
      meta(),
    )
    expect(doc.experiments[0]!.history.at(-1)).toMatchObject({ change: 'activate', revision: 2 })
  })

  it('refuses a second live experiment on the instance with ANOTHER_EXPERIMENT_LIVE', () => {
    const doc = createExperiment(live('a'), input('b'), meta())
    expect(codeOf(() => activateExperiment(doc, 'b', meta()))).toBe('ANOTHER_EXPERIMENT_LIVE')
  })

  it('allows activating when the other experiment is stopped', () => {
    const doc = createExperiment(stopped('a'), input('b'), meta())
    expect(stateOf(activateExperiment(doc, 'b', meta()), 'b')).toBe('live')
  })

  it('refuses an experiment that is live or archived with INVALID_STATE', () => {
    expect(codeOf(() => activateExperiment(live(), 'paywall-2026', meta()))).toBe('INVALID_STATE')
    expect(codeOf(() => activateExperiment(archived(), 'paywall-2026', meta()))).toBe(
      'INVALID_STATE',
    )
  })

  it('refuses an experiment whose arms do not cover the same locales, with LOCALES_INCOMPLETE', () => {
    const odd = JSON.parse(JSON.stringify(made())) as { experiments: { control: StoredArm }[] }
    odd.experiments[0]!.control = arm('control', {}, { es: {} })
    // A draft may hold such arms in a stored document; activating it is what is refused.
    const doc = parseDocument(new TextEncoder().encode(JSON.stringify(odd)))
    if (!doc.ok) throw new Error('fixture')
    expect(codeOf(() => activateExperiment(doc.document, 'paywall-2026', meta()))).toBe(
      'LOCALES_INCOMPLETE',
    )
  })

  it('refuses a missing experiment with NOT_FOUND', () => {
    expect(() => activateExperiment(made(), 'nope', meta())).toThrow(NotFoundError)
    expect(codeOf(() => activateExperiment(made(), 'nope', meta()))).toBe('NOT_FOUND')
  })
})

describe('deactivate, archive, unarchive and delete', () => {
  it('deactivates a live experiment', () => {
    expect(stateOf(stopped())).toBe('stopped')
  })

  it('refuses to deactivate an experiment that is not live with INVALID_STATE', () => {
    expect(codeOf(() => deactivateExperiment(made(), 'paywall-2026', meta()))).toBe('INVALID_STATE')
  })

  it('archives a draft and a stopped experiment', () => {
    expect(stateOf(archiveExperiment(made(), 'paywall-2026', meta()))).toBe('archived')
    expect(stateOf(archived())).toBe('archived')
  })

  it('refuses to archive a live experiment with EXPERIMENT_IS_LIVE', () => {
    expect(codeOf(() => archiveExperiment(live(), 'paywall-2026', meta()))).toBe(
      'EXPERIMENT_IS_LIVE',
    )
  })

  it('refuses to archive an archived experiment with INVALID_STATE', () => {
    expect(codeOf(() => archiveExperiment(archived(), 'paywall-2026', meta()))).toBe(
      'INVALID_STATE',
    )
  })

  it('unarchives to stopped, and keeps every earlier entry', () => {
    const doc = unarchiveExperiment(archived(), 'paywall-2026', meta())
    expect(stateOf(doc)).toBe('stopped')
    expect(doc.experiments[0]!.history.map((e) => e.change)).toEqual([
      'create',
      'activate',
      'deactivate',
      'archive',
      'unarchive',
    ])
  })

  it('refuses to unarchive an experiment that is not archived with INVALID_STATE', () => {
    expect(codeOf(() => unarchiveExperiment(stopped(), 'paywall-2026', meta()))).toBe(
      'INVALID_STATE',
    )
  })

  it('deletes an archived experiment, history included, and keeps the others', () => {
    const both = createExperiment(archived('a'), input('b'), meta())
    const doc = deleteExperiment(both, 'a')
    expect(doc.experiments.map((e) => e.name)).toEqual(['b'])
  })

  it('refuses to delete an experiment that is not archived with NOT_ARCHIVED', () => {
    for (const doc of [made(), live(), stopped()]) {
      expect(codeOf(() => deleteExperiment(doc, 'paywall-2026'))).toBe('NOT_ARCHIVED')
    }
  })

  it('refuses a missing experiment with NOT_FOUND on every change', () => {
    const doc = made()
    expect(codeOf(() => deactivateExperiment(doc, 'x', meta()))).toBe('NOT_FOUND')
    expect(codeOf(() => archiveExperiment(doc, 'x', meta()))).toBe('NOT_FOUND')
    expect(codeOf(() => unarchiveExperiment(doc, 'x', meta()))).toBe('NOT_FOUND')
    expect(codeOf(() => deleteExperiment(doc, 'x'))).toBe('NOT_FOUND')
    expect(codeOf(() => updateExperiment(doc, 'x', { label: 'l' }, meta()))).toBe('NOT_FOUND')
  })

  it('a deleted name can be created again', () => {
    const doc = createExperiment(
      deleteExperiment(archived(), 'paywall-2026'),
      input('paywall-2026'),
      meta(),
    )
    expect(stateOf(doc)).toBe('draft')
  })
})

describe('updateExperiment: what a revision may change', () => {
  const fixed = { control: arm('control', { layout: 'classic', n: 2 }) }

  it('fixes a payload on a draft, a live and a stopped experiment: revision plus one, nobody moves', () => {
    for (const make of [made, live, stopped]) {
      const before = make().experiments[0]!
      const after = updateExperiment(make(), 'paywall-2026', fixed, meta()).experiments[0]!
      expect(after.history.at(-1)!.change).toBe('update')
      expect(viewOf(after).revision).toBe(viewOf(before).revision + 1)
      expect(after.seed).toBe(before.seed)
      expect(after.splits).toEqual(before.splits)
      expect(after.control.data).toEqual({ layout: 'classic', n: 2 })
    }
  })

  it('matches variations by name, so an arm that is not named stays as it was', () => {
    const two = made('a', {
      variations: [arm('v1', { n: 1 }), arm('v2', { n: 2 })],
      splits: [40, 30, 30],
      control: arm('control', { n: 0 }),
    })
    const doc = updateExperiment(two, 'a', { variations: [arm('v2', { n: 9 })] }, meta())
    const exp = doc.experiments[0]!
    expect(exp.variations.map((v) => v.data)).toEqual([{ n: 1 }, { n: 9 }])
  })

  it('fixes a locale overlay on a live experiment as long as every arm still covers the same locales', () => {
    const base = made('a', {
      control: arm('control', { t: 'a' }, { es: { t: 'a' } }),
      variations: [arm('v', { t: 'b' }, { es: { t: 'b' } })],
    })
    const doc = updateExperiment(
      activateExperiment(base, 'a', meta()),
      'a',
      { control: arm('control', { t: 'a' }, { es: { t: 'c' } }) },
      meta(),
    )
    expect(viewOf(doc.experiments[0]!).revision).toBe(2)
  })

  it('refuses an update that would leave the arms without the same locales with LOCALES_INCOMPLETE', () => {
    expect(
      codeOf(() =>
        updateExperiment(
          live(),
          'paywall-2026',
          { control: arm('control', {}, { es: {} }) },
          meta(),
        ),
      ),
    ).toBe('LOCALES_INCOMPLETE')
    expect(
      codeOf(() =>
        updateExperiment(
          made(),
          'paywall-2026',
          { control: arm('control', {}, { es: {} }) },
          meta(),
        ),
      ),
    ).toBe('LOCALES_INCOMPLETE')
  })

  it('refuses a new split table on a live or stopped experiment with LIVE_CHANGE_REFUSED', () => {
    for (const make of [live, stopped]) {
      expect(
        codeOf(() => updateExperiment(make(), 'paywall-2026', { splits: [10, 90] }, meta())),
      ).toBe('LIVE_CHANGE_REFUSED')
    }
  })

  it('refuses an added arm on a live experiment with LIVE_CHANGE_REFUSED', () => {
    expect(
      codeOf(() =>
        updateExperiment(live(), 'paywall-2026', { variations: [arm('extra', {})] }, meta()),
      ),
    ).toBe('LIVE_CHANGE_REFUSED')
  })

  it('refuses a renamed control on a live experiment with LIVE_CHANGE_REFUSED', () => {
    expect(
      codeOf(() =>
        updateExperiment(live(), 'paywall-2026', { control: arm('renamed', { n: 1 }) }, meta()),
      ),
    ).toBe('LIVE_CHANGE_REFUSED')
  })

  it('refuses a split table or an arm change on a draft created with continueFrom', () => {
    const base = made()
    const exp = { ...base.experiments[0]!, continueFrom: 'earlier' }
    const doc = { ...base, experiments: [exp] } as StoredDocument
    expect(codeOf(() => updateExperiment(doc, 'paywall-2026', { splits: [10, 90] }, meta()))).toBe(
      'LIVE_CHANGE_REFUSED',
    )
    expect(
      codeOf(() =>
        updateExperiment(doc, 'paywall-2026', { variations: [arm('extra', {})] }, meta()),
      ),
    ).toBe('LIVE_CHANGE_REFUSED')
    expect(
      viewOf(updateExperiment(doc, 'paywall-2026', fixed, meta()).experiments[0]!).revision,
    ).toBe(2)
  })

  it('lets a draft that was never live change its split table: an update entry, revision plus one', () => {
    const doc = updateExperiment(made(), 'paywall-2026', { splits: [10, 90] }, meta())
    expect(doc.experiments[0]!.splits).toEqual([1000, 9000])
    expect(doc.experiments[0]!.history.at(-1)).toMatchObject({ change: 'update', revision: 2 })
  })

  it('lets a draft that was never live change its arms, given the whole list and a table to match', () => {
    const doc = updateExperiment(
      made(),
      'paywall-2026',
      { variations: [arm('a', { n: 1 }), arm('b', { n: 2 })], splits: [50, 25, 25] },
      meta(),
    )
    expect(doc.experiments[0]!.variations.map((v) => v.name)).toEqual(['a', 'b'])
    expect(doc.experiments[0]!.splits).toEqual([5000, 2500, 2500])
    const fewer = updateExperiment(
      doc,
      'paywall-2026',
      { variations: [arm('only', {})], splits: [70, 30] },
      meta(),
    )
    expect(fewer.experiments[0]!.variations.map((v) => v.name)).toEqual(['only'])
  })

  it('refuses a draft arm added with no split table, as INVALID_SPLIT_TABLE', () => {
    expect(
      codeOf(() =>
        updateExperiment(made(), 'paywall-2026', { variations: [arm('extra', {})] }, meta()),
      ),
    ).toBe('INVALID_SPLIT_TABLE')
  })

  it('treats a change that sets only the variations as a content update: an archived experiment refuses it', () => {
    expect(
      codeOf(() =>
        updateExperiment(
          archived(),
          'paywall-2026',
          { variations: [arm('slideshow', { n: 9 })] },
          meta(),
        ),
      ),
    ).toBe('INVALID_STATE')
  })

  it('refuses a payload update on an archived experiment with INVALID_STATE', () => {
    expect(codeOf(() => updateExperiment(archived(), 'paywall-2026', fixed, meta()))).toBe(
      'INVALID_STATE',
    )
  })

  it('writes nothing for an update that changes no value: same document back, no new entry', () => {
    const doc = live()
    const same = {
      control: arm('control', { n: 1, layout: 'classic' }),
      variations: [arm('slideshow', { n: 1, layout: 'slideshow' })],
    }
    expect(updateExperiment(doc, 'paywall-2026', same, meta())).toBe(doc)
    const draft = made()
    expect(updateExperiment(draft, 'paywall-2026', { ...same, splits: [50, 50] }, meta())).toBe(
      draft,
    )
    expect(updateExperiment(doc, 'paywall-2026', {}, meta())).toBe(doc)
    expect(updateExperiment(doc, 'paywall-2026', { splits: [50, 50] }, meta())).toBe(doc)
  })

  it.each([
    ['one value off', [50.02, 49.98]],
    ['one value matching', [50.01, 50]],
    ['an extra arm', [50.01, 49.99, 0]],
    ['a hole', new Array<number>(2)],
    ['text', ['50.01', '49.99'] as unknown as number[]],
  ])('refuses splits that are not exactly the stored ones (%s)', (_name, splits) => {
    const base = made()
    const uneven: StoredDocument = {
      ...base,
      experiments: [{ ...base.experiments[0]!, splits: [5001, 4999] }],
    }
    expect(codeOf(() => updateExperiment(uneven, 'paywall-2026', { splits }, meta()))).toBe(
      'INVALID_SPLIT_TABLE',
    )
  })

  it('compares payloads by value, key order ignored, and arrays in order', () => {
    expect(jsonEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true)
    expect(jsonEqual([1, 2], [2, 1])).toBe(false)
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(jsonEqual({ a: 1 }, { b: 1 })).toBe(false)
    expect(jsonEqual([], {})).toBe(false)
    expect(jsonEqual(null, {})).toBe(false)
    expect(jsonEqual(1, 'x')).toBe(false)
    expect(jsonEqual([1], [1, 2])).toBe(false)
  })

  it('compares a payload nested a hundred thousand levels deep without overflowing the stack', () => {
    const deep = (): unknown => {
      let value: unknown = 1
      for (let i = 0; i < 100_000; i += 1) value = { v: value }
      return value
    }
    expect(jsonEqual(deep() as never, deep() as never)).toBe(true)
  })

  it('a payload change adds one update entry and the operator is recorded', () => {
    const doc = updateExperiment(live(), 'paywall-2026', fixed, meta('sk'))
    expect(doc.experiments[0]!.history.at(-1)).toMatchObject({ change: 'update', operator: 'sk' })
  })
})

describe('labels', () => {
  it('a label change adds a label entry and keeps the revision, in every state', () => {
    for (const make of [made, live, stopped, archived]) {
      const doc = updateExperiment(make(), 'paywall-2026', { label: 'New title' }, meta())
      const exp = doc.experiments[0]!
      expect(exp.label).toBe('New title')
      expect(exp.history.at(-1)!.change).toBe('label')
      expect(viewOf(exp).revision).toBe(viewOf(make().experiments[0]!).revision)
      expect(viewOf(exp).state).toBe(viewOf(make().experiments[0]!).state)
    }
  })

  it('a label equal to the stored one writes nothing', () => {
    const doc = made('a', { label: 'Same' })
    expect(updateExperiment(doc, 'a', { label: 'Same' }, meta())).toBe(doc)
  })

  it('a payload update that also changes the label adds an update and then a label entry', () => {
    const doc = updateExperiment(
      live(),
      'paywall-2026',
      { control: arm('control', { n: 5 }), label: 'Both' },
      meta(),
    )
    expect(doc.experiments[0]!.history.slice(-2).map((e) => [e.change, e.revision])).toEqual([
      ['update', 2],
      ['label', 2],
    ])
  })

  it('refuses a label with a control character with INVALID_NAME', () => {
    expect(
      codeOf(() => updateExperiment(made(), 'paywall-2026', { label: 'bad\u0000' }, meta())),
    ).toBe('INVALID_NAME')
  })
})

describe('one live experiment per instance, and unique names', () => {
  it('a document with two live experiments is refused as it is read and as it is written', () => {
    const one = live('a')
    const two = createExperiment(one, input('b'), meta())
    const forged = {
      ...two,
      experiments: [
        one.experiments[0]!,
        {
          ...two.experiments[1]!,
          history: [
            ...two.experiments[1]!.history,
            { change: 'activate', at: '2099-01-01T00:00:00.000Z', revision: 1 },
          ],
        },
      ],
    } as StoredDocument
    const text = JSON.stringify(forged)
    const result = parseDocument(new TextEncoder().encode(text))
    expect(result).toMatchObject({
      ok: false,
      problem: { rule: 'liveExperiments', path: 'experiments[1]' },
    })
    expect(codeOf(() => serializeDocument(forged))).toBe('ANOTHER_EXPERIMENT_LIVE')
  })
})

describe('a swapped-out experiment can be archived and deleted', () => {
  it('leaves the document valid and round-tripping', () => {
    const two = createExperiment(live('a'), input('b'), meta())
    const at = meta('sk').at
    const [a, b] = two.experiments
    // The swap operation is a later item; its two entries are written by hand here.
    const swapped = {
      ...two,
      experiments: [
        {
          ...a!,
          history: [...a!.history, { change: 'swap', at, revision: 1, operator: 'sk', with: 'b' }],
        },
        {
          ...b!,
          history: [...b!.history, { change: 'swap', at, revision: 1, operator: 'sk', with: 'a' }],
        },
      ],
    } as StoredDocument
    const first = parseDocument(serializeDocument(swapped))
    expect(first.ok).toBe(true)
    expect([stateOf(swapped, 'a'), stateOf(swapped, 'b')]).toEqual(['stopped', 'live'])

    const gone = deleteExperiment(archiveExperiment(swapped, 'a', meta()), 'a')
    expect(gone.experiments.map((e) => e.name)).toEqual(['b'])
    const bytes = serializeDocument(gone)
    const parsed = parseDocument(bytes)
    if (!parsed.ok) throw new Error(`refused: ${parsed.problem.rule}`)
    expect(Buffer.from(serializeDocument(parsed.document)).equals(Buffer.from(bytes))).toBe(true)
    expect(stateOf(parsed.document, 'b')).toBe('live')
  })
})

/** `a` live and `b` in the given state. */
const pair = (second: 'draft' | 'stopped' | 'archived' = 'draft'): StoredDocument => {
  let doc = createExperiment(
    createExperiment(EMPTY_DOCUMENT, input('a'), meta()),
    input('b'),
    meta(),
  )
  if (second !== 'draft') {
    doc = deactivateExperiment(activateExperiment(doc, 'b', meta()), 'b', meta())
  }
  if (second === 'archived') doc = archiveExperiment(doc, 'b', meta())
  return activateExperiment(doc, 'a', meta())
}

describe('continueFrom', () => {
  const earlier = (state: 'draft' | 'live' | 'stopped' | 'archived'): StoredDocument => {
    let doc = made('paywall-2025', { seed: 7 })
    if (state !== 'draft') doc = activateExperiment(doc, 'paywall-2025', meta())
    if (state === 'stopped' || state === 'archived') {
      doc = deactivateExperiment(doc, 'paywall-2025', meta())
    }
    return state === 'archived' ? archiveExperiment(doc, 'paywall-2025', meta()) : doc
  }
  /** A continuing experiment: no seed and no splits unless `extra` gives them. */
  const next = (doc: StoredDocument, extra: Partial<CreateInput> = {}) => {
    return createExperiment(
      doc,
      { ...unseeded('paywall-2026'), continueFrom: 'paywall-2025', ...extra },
      meta(),
    )
  }

  it('copies the earlier seed and counts, and records continueFrom', () => {
    const doc = next(earlier('live'))
    expect(doc.experiments[1]).toMatchObject({
      name: 'paywall-2026',
      seed: 7,
      continueFrom: 'paywall-2025',
    })
    expect(stateOf(doc)).toBe('draft')
  })

  it.each(['draft', 'live', 'stopped', 'archived'] as const)(
    'accepts an earlier experiment that is %s',
    (state) => {
      expect(next(earlier(state)).experiments).toHaveLength(2)
    },
  )

  it('refuses an earlier experiment that is not in the document with NOT_FOUND', () => {
    expect(codeOf(() => next(EMPTY_DOCUMENT))).toBe('NOT_FOUND')
    expect(() => next(EMPTY_DOCUMENT)).toThrow(NotFoundError)
  })

  it('throws a RangeError, a caller defect, for a seed given with continueFrom', () => {
    expect(() => next(earlier('stopped'), { seed: SEED })).toThrow(RangeError)
  })

  it('keeps the original seed through a continuation of a continuation', () => {
    const second = next(earlier('stopped'))
    const third = createExperiment(
      second,
      { ...unseeded('paywall-2027'), continueFrom: 'paywall-2026' },
      meta(),
    )
    expect(third.experiments[2]).toMatchObject({
      seed: 7,
      continueFrom: 'paywall-2026',
    })
  })

  it('refuses fewer arms than the earlier experiment with CONTINUE_FROM_MISMATCH', () => {
    const three = made('paywall-2025', {
      seed: 7,
      variations: [arm('slideshow', {}), arm('carousel', {})],
      splits: [34, 33, 33],
    })
    expect(codeOf(() => next(three))).toBe('CONTINUE_FROM_MISMATCH')
  })

  it.each([
    ['the same split', [50, 50]],
    ['a different split', [40, 60]],
  ])(
    'refuses splits given with continueFrom (%s): they are taken from the earlier one',
    (_n, splits) => {
      expect(codeOf(() => next(earlier('stopped'), { splits }))).toBe('CONTINUE_FROM_MISMATCH')
      expect(() => next(earlier('stopped'), { splits })).toThrow(/leave the splits out/)
    },
  )

  it('carries counts that are not whole percentages, exactly', () => {
    const base = earlier('stopped')
    const uneven: StoredDocument = {
      ...base,
      experiments: [{ ...base.experiments[0]!, splits: [5001, 4999] }],
    }
    expect(next(uneven).experiments[1]?.splits).toEqual([5001, 4999])
  })

  it('requires splits without continueFrom', () => {
    const missing = input('a', { splits: undefined })
    expect(codeOf(() => createExperiment(EMPTY_DOCUMENT, missing, meta()))).toBe(
      'INVALID_SPLIT_TABLE',
    )
  })

  it('refuses a different arm name, an added arm and a different order', () => {
    const base = earlier('stopped')
    expect(codeOf(() => next(base, { variations: [arm('carousel', { layout: 'x', n: 1 })] }))).toBe(
      'CONTINUE_FROM_MISMATCH',
    )
    expect(
      codeOf(() =>
        next(base, {
          variations: [arm('slideshow', {}), arm('extra', {})],
        }),
      ),
    ).toBe('CONTINUE_FROM_MISMATCH')
    const three = createExperiment(
      EMPTY_DOCUMENT,
      input('paywall-2025', {
        seed: SEED,
        variations: [arm('one', {}), arm('two', {})],
        splits: [50, 25, 25],
      }),
      meta(),
    )
    expect(
      codeOf(() =>
        next(three, {
          variations: [arm('two', {}), arm('one', {})],
        }),
      ),
    ).toBe('CONTINUE_FROM_MISMATCH')
    expect(
      codeOf(() =>
        next(three, {
          control: arm('one', {}),
          variations: [arm('control', {}), arm('two', {})],
        }),
      ),
    ).toBe('CONTINUE_FROM_MISMATCH')
  })

  it('continueFrom_refuses_a_unit_mismatch: another unit is refused, naming both units', () => {
    const base = made('paywall-2025', { seed: 7, unit: 'account' })
    expect(codeOf(() => next(base))).toBe('CONTINUE_FROM_MISMATCH')
    expect(() => next(base, { unit: 'session' })).toThrow(/"session".*"account"/)
    expect(codeOf(() => next(earlier('stopped'), { unit: 'session' }))).toBe(
      'CONTINUE_FROM_MISMATCH',
    )
  })

  it('continueFrom_validates_the_unit_first: an invalid unit is INVALID_NAME, as without continueFrom', () => {
    const base = made('paywall-2025', { seed: 7, unit: 'account' })
    for (const unit of ['', 'user\u0000']) {
      expect(codeOf(() => next(base, { unit }))).toBe('INVALID_NAME')
    }
  })

  it('continueFrom_accepts_the_same_unit, a missing unit meaning user on both sides', () => {
    const account = made('paywall-2025', { seed: 7, unit: 'account' })
    expect(next(account, { unit: 'account' }).experiments[1]).toMatchObject({ unit: 'account' })
    expect(next(earlier('stopped'), { unit: 'user' }).experiments[1]).toMatchObject({
      unit: 'user',
    })
    expect(next(earlier('stopped')).experiments[1]).toMatchObject({ unit: 'user' })
  })

  it('continueFrom_unit_is_not_re-checked_on_read: a stored mismatch still parses and serves', () => {
    const base = made('paywall-2025', { seed: 7, unit: 'account' })
    const doc = next(base, { unit: 'account' })
    const bytes = serializeDocument({
      ...doc,
      experiments: [doc.experiments[0]!, { ...doc.experiments[1]!, unit: 'session' }],
    })
    expect(parseDocument(bytes).ok).toBe(true)
  })

  it('accepts changed payloads, since only names and splits keep users in their arm', () => {
    const doc = next(earlier('live'), { control: arm('control', { layout: 'new' }) })
    expect(doc.experiments[1]!.control.data).toEqual({ layout: 'new' })
  })

  it('still needs a seed when it continues nothing', () => {
    const noSeed = { ...unseeded('a'), splits: [50, 50] }
    expect(() => createExperiment(EMPTY_DOCUMENT, noSeed, meta())).toThrow(RangeError)
  })

  it('round-trips through the document writer', () => {
    const doc = next(earlier('archived'))
    const parsed = parseDocument(serializeDocument(doc))
    expect(parsed.ok).toBe(true)
  })
})

describe('swapExperiment', () => {
  it.each(['draft', 'stopped'] as const)('stops the live one and starts a %s one', (second) => {
    const doc = swapExperiment(pair(second), 'a', 'b', meta('sk'))
    expect([stateOf(doc, 'a'), stateOf(doc, 'b')]).toEqual(['stopped', 'live'])
  })

  it('records a swap entry on both, naming the other, at the same time and operator', () => {
    const at = meta('sk')
    const doc = swapExperiment(pair(), 'a', 'b', at)
    const [a, b] = doc.experiments.map((e) => e.history.at(-1)!)
    expect(a).toEqual({ change: 'swap', at: at.at, revision: 1, operator: 'sk', with: 'b' })
    expect(b).toEqual({ change: 'swap', at: at.at, revision: 1, operator: 'sk', with: 'a' })
  })

  it('omits the operator on both when none is given', () => {
    const doc = swapExperiment(pair(), 'a', 'b', meta())
    for (const e of doc.experiments) expect(e.history.at(-1)).not.toHaveProperty('operator')
  })

  it('changes no revision', () => {
    const before = pair()
    const doc = swapExperiment(update(before), 'a', 'b', meta())
    expect(doc.experiments.map((e) => viewOf(e).revision)).toEqual(
      update(before).experiments.map((e) => viewOf(e).revision),
    )
    expect(viewOf(doc.experiments[0]!).revision).toBe(2)
    function update(d: StoredDocument) {
      return updateExperiment(d, 'a', { control: arm('control', { n: 7 }) }, meta())
    }
  })

  it('refuses when the first is not live, with INVALID_STATE', () => {
    expect(
      codeOf(() => swapExperiment(deactivateExperiment(pair(), 'a', meta()), 'a', 'b', meta())),
    ).toBe('INVALID_STATE')
    expect(codeOf(() => swapExperiment(pair(), 'b', 'a', meta()))).toBe('INVALID_STATE')
  })

  it('refuses an archived second and the same experiment twice, with INVALID_STATE', () => {
    expect(codeOf(() => swapExperiment(pair('archived'), 'a', 'b', meta()))).toBe('INVALID_STATE')
    expect(codeOf(() => swapExperiment(pair(), 'a', 'a', meta()))).toBe('INVALID_STATE')
  })

  it('refuses a missing experiment on either side with NOT_FOUND', () => {
    expect(codeOf(() => swapExperiment(pair(), 'a', 'zzz', meta()))).toBe('NOT_FOUND')
    expect(codeOf(() => swapExperiment(pair(), 'zzz', 'b', meta()))).toBe('NOT_FOUND')
    expect(() => swapExperiment(pair(), 'a', 'zzz', meta())).toThrow(NotFoundError)
  })

  it('refuses a second whose arms do not cover the same locales with LOCALES_INCOMPLETE', () => {
    // A document that reads fine (create checks locales), made incomplete by hand to reach the swap check.
    const doc = pair()
    const b = doc.experiments[1]!
    const broken = {
      ...doc,
      experiments: [
        doc.experiments[0]!,
        { ...b, control: { ...b.control, locales: { 'fr-FR': { n: 1 } } } },
      ],
    } as unknown as StoredDocument
    expect(codeOf(() => swapExperiment(broken, 'a', 'b', meta()))).toBe('LOCALES_INCOMPLETE')
  })

  it('does not change the input and returns frozen results that parse and round-trip', () => {
    const before = pair()
    const snapshot = JSON.stringify(before)
    const doc = swapExperiment(before, 'a', 'b', meta('sk'))
    expect(JSON.stringify(before)).toBe(snapshot)
    expect(Object.isFrozen(doc)).toBe(true)
    const bytes = serializeDocument(doc)
    const parsed = parseDocument(bytes)
    if (!parsed.ok) throw new Error(`refused: ${parsed.problem.rule}`)
    expect(Buffer.from(serializeDocument(parsed.document)).equals(Buffer.from(bytes))).toBe(true)
    expect([stateOf(parsed.document, 'a'), stateOf(parsed.document, 'b')]).toEqual([
      'stopped',
      'live',
    ])
  })

  it('counts as deactivatedAt for the one it stops and activatedAt for the one it starts', () => {
    const at = meta()
    const doc = swapExperiment(pair(), 'a', 'b', at)
    expect(viewOf(doc.experiments[0]!).deactivatedAt).toBe(at.at)
    expect(viewOf(doc.experiments[1]!).activatedAt).toBe(at.at)
  })

  it('works with a continuing experiment: users keep their arm because the seed is shared', () => {
    const base = live('paywall-2025')
    const doc = swapExperiment(
      createExperiment(base, { ...unseeded('paywall-2026'), continueFrom: 'paywall-2025' }, meta()),
      'paywall-2025',
      'paywall-2026',
      meta(),
    )
    expect(doc.experiments[0]!.seed).toBe(doc.experiments[1]!.seed)
    expect(stateOf(doc, 'paywall-2026')).toBe('live')
  })
})

describe('a swap partner that is deleted and created again', () => {
  it('lets the name be created again, and the document parses and round-trips', () => {
    let doc = swapExperiment(pair(), 'a', 'b', meta('sk'))
    // b is live after the swap; stop it, archive it, delete it, then create a new b.
    doc = deactivateExperiment(doc, 'b', meta())
    doc = deleteExperiment(archiveExperiment(doc, 'b', meta()), 'b')
    doc = createExperiment(doc, input('b'), meta())
    expect(stateOf(doc, 'b')).toBe('draft')
    const bytes = serializeDocument(doc)
    const parsed = parseDocument(bytes)
    if (!parsed.ok) throw new Error(`refused: ${parsed.problem.rule}`)
    expect(Buffer.from(serializeDocument(parsed.document)).equals(Buffer.from(bytes))).toBe(true)
  })
})

describe('a swap never leaves a moment when users get the default', () => {
  const liveCount = (doc: StoredDocument) =>
    doc.experiments.filter((e) => viewOf(e).state === 'live').length

  it('is one new document, and in it exactly one experiment is live: B', () => {
    const start = pair()
    const documents = [start]
    documents.push(swapExperiment(start, 'a', 'b', meta()))
    expect(documents.map(liveCount)).toEqual([1, 1])
    expect(stateOf(documents[0]!, 'a')).toBe('live')
    expect(stateOf(documents[1]!, 'b')).toBe('live')
    expect(documents).toHaveLength(2)
  })

  it('holds for every pair of starting states a swap is allowed from', () => {
    for (const second of ['draft', 'stopped'] as const) {
      let doc = createExperiment(
        createExperiment(EMPTY_DOCUMENT, input('a'), meta()),
        input('b'),
        meta(),
      )
      if (second === 'stopped') {
        doc = deactivateExperiment(activateExperiment(doc, 'b', meta()), 'b', meta())
      }
      doc = activateExperiment(doc, 'a', meta())
      expect(liveCount(doc)).toBe(1)
      expect(liveCount(swapExperiment(doc, 'a', 'b', meta()))).toBe(1)
    }
  })

  it('contrast: deactivate then activate passes through a document with nothing live', () => {
    const start = pair()
    const between = deactivateExperiment(start, 'a', meta())
    const end = activateExperiment(between, 'b', meta())
    expect([start, between, end].map(liveCount)).toEqual([1, 0, 1])
  })
})

/**
 * What 04's state figure allows, written out by hand and deliberately not read from the source
 * table: the next state for each change, or null where the change is refused. `swap` is read from
 * the target's side: the property test swaps between the two experiments.
 */
const EXPECTED: Record<ExperimentState, Record<string, ExperimentState | 'gone' | null>> = {
  draft: {
    activate: 'live',
    swap: 'live',
    deactivate: null,
    update: 'draft',
    label: 'draft',
    archive: 'archived',
    unarchive: null,
    delete: null,
  },
  live: {
    activate: null,
    swap: 'stopped',
    deactivate: 'stopped',
    update: 'live',
    label: 'live',
    archive: null,
    unarchive: null,
    delete: null,
  },
  stopped: {
    activate: 'live',
    swap: 'live',
    deactivate: null,
    update: 'stopped',
    label: 'stopped',
    archive: 'archived',
    unarchive: null,
    delete: null,
  },
  archived: {
    activate: null,
    swap: null,
    deactivate: null,
    update: null,
    label: 'archived',
    archive: null,
    unarchive: 'stopped',
    delete: 'gone',
  },
}

describe('property: random changes follow the figure', () => {
  type Op =
    | 'create'
    | 'activate'
    | 'swap'
    | 'deactivate'
    | 'archive'
    | 'unarchive'
    | 'delete'
    | 'update'
    | 'label'
  const OPS: Op[] = [
    'activate',
    'swap',
    'deactivate',
    'archive',
    'unarchive',
    'delete',
    'update',
    'label',
  ]

  // A fixed-seed property whose duration depends on the machine load: it carries an explicit timeout.
  it('replayed states equal the states the table tracked, every intermediate document is valid and the bytes round-trip', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            op: fc.constantFrom(...OPS),
            target: fc.constantFrom('a', 'b'),
            value: fc.integer({ min: 0, max: 9 }),
          }),
          // Long sequences, so a run reaches every state and leaves it again.
          { minLength: 20, maxLength: 60 },
        ),
        (steps) => {
          let doc = createExperiment(
            createExperiment(EMPTY_DOCUMENT, input('a'), meta()),
            input('b'),
            meta(),
          )
          const tracked = new Map<string, ExperimentState | 'gone'>([
            ['a', 'draft'],
            ['b', 'draft'],
          ])
          for (const { op, target, value } of steps) {
            const state = tracked.get(target)!
            if (state === 'gone') {
              doc = createExperiment(doc, input(target), meta())
              tracked.set(target, 'draft')
              continue
            }
            const before = doc
            const partner = target === 'a' ? 'b' : 'a'
            const apply = (): typeof doc => {
              if (op === 'activate') return activateExperiment(before, target, meta())
              if (op === 'swap') return swapExperiment(before, partner, target, meta())
              if (op === 'deactivate') return deactivateExperiment(before, target, meta())
              if (op === 'archive') return archiveExperiment(before, target, meta())
              if (op === 'unarchive') return unarchiveExperiment(before, target, meta())
              if (op === 'delete') return deleteExperiment(before, target)
              if (op === 'update') {
                return updateExperiment(
                  before,
                  target,
                  { control: arm('control', { n: value }) },
                  meta(),
                )
              }
              return updateExperiment(before, target, { label: `label ${value}` }, meta())
            }
            const otherLive = [...tracked].some(([n, s]) => n !== target && s === 'live')
            const partnerState = tracked.get(partner)!
            // A swap needs the partner live and the target draft or stopped.
            const swapOk = partnerState === 'live' && EXPECTED[state].swap !== null
            const next =
              op === 'activate' && otherLive
                ? null
                : op === 'swap'
                  ? swapOk
                    ? 'live'
                    : null
                  : EXPECTED[state][op]!
            // A change the figure refuses must be refused by the code too, not skipped.
            if (next === null) {
              expect(apply).toThrow()
              continue
            }
            doc = apply()
            tracked.set(target, next)
            if (op === 'swap') tracked.set(partner, 'stopped')
            const bytes = serializeDocument(doc)
            const parsed = parseDocument(bytes)
            if (!parsed.ok) throw new Error(`intermediate document refused: ${parsed.problem.rule}`)
            expect(Buffer.from(serializeDocument(parsed.document)).equals(Buffer.from(bytes))).toBe(
              true,
            )
          }
          for (const exp of doc.experiments) {
            expect(viewOf(exp).state).toBe(tracked.get(exp.name))
          }
          const final = parseDocument(serializeDocument(doc))
          if (!final.ok) throw new Error('final document refused')
          expect(final.document.experiments.map((e) => [e.name, viewOf(e).state])).toEqual(
            doc.experiments.map((e) => [e.name, tracked.get(e.name)]),
          )
          expect(doc.experiments.length).toBe(
            [...tracked.values()].filter((s) => s !== 'gone').length,
          )
        },
      ),
      { seed: 20261126, numRuns: 200 },
    )
  }, 30_000)
})

describe('every change holds the document it makes to the maxLocaleValues given', () => {
  const translated = (name: string): CreateInput =>
    input(name, {
      control: arm('control', { n: 1 }, { es: { n: 2 } }),
      variations: [arm('slideshow', { n: 1 }, { es: { n: 2 } })],
    })
  /** \`kept\` is a translated draft, so any change to \`other\` leaves payload values to count. */
  const withKept = (other: StoredDocument): StoredDocument =>
    createExperiment(other, translated('kept'), meta())
  const limits = { maxLocaleValues: 1 }

  it.each<[string, () => unknown]>([
    ['create', () => createExperiment(EMPTY_DOCUMENT, translated('new'), meta(), limits)],
    ['activate', () => activateExperiment(withKept(made()), 'paywall-2026', meta(), limits)],
    ['swap', () => swapExperiment(withKept(live()), 'paywall-2026', 'kept', meta(), limits)],
    ['deactivate', () => deactivateExperiment(withKept(live()), 'paywall-2026', meta(), limits)],
    ['archive', () => archiveExperiment(withKept(made()), 'paywall-2026', meta(), limits)],
    ['unarchive', () => unarchiveExperiment(withKept(archived()), 'paywall-2026', meta(), limits)],
    ['delete', () => deleteExperiment(withKept(archived()), 'paywall-2026', limits)],
    [
      'update',
      () => updateExperiment(withKept(made()), 'paywall-2026', { label: 'x' }, meta(), limits),
    ],
  ])('%s', (_, change) => {
    expect(codeOf(change)).toBe('DOCUMENT_TOO_LARGE')
  })
})
