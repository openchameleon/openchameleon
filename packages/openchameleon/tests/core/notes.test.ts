import { describe, expect, it } from 'vitest'
import { parseDocument, serializeDocument } from '@/core/document.js'
import type { Notes, StoredArm, StoredDocument } from '@/core/document.js'
import { ValidationError } from '@/core/errors.js'
import {
  activateExperiment,
  archiveExperiment,
  createExperiment,
  EMPTY_DOCUMENT,
  updateExperiment,
  viewOf,
} from '@/core/lifecycle.js'
import type { CreateInput, UpdateInput } from '@/core/lifecycle.js'

const at = '2026-03-01T10:00:00.000Z'
const arm = (name: string, n = 1): StoredArm => ({ name, data: { n } })

const input = (name: string, notes?: Notes): CreateInput => ({
  name,
  seed: 7,
  control: arm('control'),
  variations: [arm('b')],
  splits: [50, 50],
  ...(notes === undefined ? {} : { notes }),
})

const made = (notes?: Notes): StoredDocument =>
  createExperiment(EMPTY_DOCUMENT, input('one', notes), { at })

const update = (document: StoredDocument, changes: UpdateInput): StoredDocument =>
  updateExperiment(document, 'one', changes, { at })

const experiment = (document: StoredDocument) => document.experiments[0]!
const changesOf = (document: StoredDocument) => experiment(document).history.map((e) => e.change)

const numbered = (count: number): Notes =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 'x']))

/** A stored document whose experiment has these notes, written by hand. */
function readWith(notes: unknown) {
  const raw = JSON.parse(new TextDecoder().decode(serializeDocument(made()))) as {
    experiments: Record<string, unknown>[]
  }
  raw.experiments[0]!.notes = notes
  return parseDocument(new TextEncoder().encode(JSON.stringify(raw)))
}

const BAD: readonly (readonly [string, unknown])[] = [
  ['21 notes', numbered(21)],
  ['a key that breaks the name rule', { 'Bad Key': 'x' }],
  ['a key of 65 characters', { ['k'.repeat(65)]: 'x' }],
  ['an empty value', { goal: '' }],
  ['a value of 1,001 characters', { goal: 'x'.repeat(1001) }],
  ['a tab', { goal: 'a\tb' }],
  ['an escape character', { goal: 'a\u001bb' }],
  ['a value that is not text', { goal: 1 }],
  ['a list in place of the notes', ['a']],
  ['text in place of the notes', 'a'],
  ['null in place of the notes', null],
]

describe('the notes of an experiment: the document rules', () => {
  it.each(BAD)('a read refuses %s', (_, notes) => {
    expect(readWith(notes)).toMatchObject({ ok: false, problem: { rule: 'notes' } })
  })

  it.each(BAD)('a write refuses %s as INVALID_NAME', (_, notes) => {
    let thrown: unknown
    try {
      made(notes as Notes)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ValidationError)
    expect((thrown as ValidationError).code).toBe('INVALID_NAME')
  })

  it('accepts 20 notes, a value of 1,000 characters and line breaks', () => {
    expect(experiment(made(numbered(20))).notes).toEqual(numbered(20))
    const notes = { goal: 'x'.repeat(1000), 'owner_2-b': 'first\nsecond\r\nthird' }
    expect(experiment(made(notes)).notes).toEqual(notes)
    expect(readWith(notes)).toMatchObject({ ok: true })
  })

  it('stores empty notes as no field, on a write and on a read', () => {
    expect('notes' in experiment(made({}))).toBe(false)
    const read = readWith({})
    expect(read.ok && 'notes' in experiment(read.document)).toBe(false)
  })

  it('writes the notes after the label, their keys in the order given', () => {
    const document = createExperiment(
      EMPTY_DOCUMENT,
      { ...input('one', { zeta: 'z', alpha: 'a' }), label: 'L' },
      { at },
    )
    expect(new TextDecoder().decode(serializeDocument(document))).toBe(
      '{"formatVersion":2,"experiments":[{"name":"one","label":"L","notes":{"zeta":"z","alpha":"a"},' +
        '"unit":"user","seed":7,"algorithmVersion":2,"splits":[5000,5000],' +
        '"control":{"name":"control","data":{"n":1}},"variations":[{"name":"b","data":{"n":1}}],' +
        `"history":[{"change":"create","at":"${at}","revision":1}]}]}`,
    )
  })

  it('writes the notes and reads them back, format version 2', () => {
    const notes = { goal: 'more sales', link: 'https://example.com/a?b=c' }
    const read = parseDocument(serializeDocument(made(notes)))
    expect(read.ok && experiment(read.document).notes).toEqual(notes)
    expect(read.ok && read.document.formatVersion).toBe(2)
  })
})

describe('the notes of an experiment: changing them', () => {
  it('a create with notes records nothing but the create', () => {
    expect(changesOf(made({ goal: 'a' }))).toEqual(['create'])
  })

  it('a change records a notes entry, adds no revision and moves nothing', () => {
    const before = activateExperiment(made({ goal: 'a' }), 'one', { at })
    const after = update(before, { notes: { owner: 'b' } })
    expect(experiment(after).notes).toEqual({ owner: 'b' })
    expect(changesOf(after)).toEqual(['create', 'activate', 'notes'])
    expect(viewOf(experiment(after))).toMatchObject({ state: 'live', revision: 1 })
    expect(experiment(after).splits).toEqual(experiment(before).splits)
    expect(experiment(after).seed).toBe(experiment(before).seed)
  })

  it('{} removes the notes and records it', () => {
    const after = update(made({ goal: 'a' }), { notes: {} })
    expect('notes' in experiment(after)).toBe(false)
    expect(changesOf(after)).toEqual(['create', 'notes'])
  })

  it('equal notes in another key order, or {} where there are none, change nothing', () => {
    const before = made({ goal: 'a', owner: 'b' })
    expect(update(before, { notes: { owner: 'b', goal: 'a' } })).toBe(before)
    const bare = made()
    expect(update(bare, { notes: {} })).toBe(bare)
  })

  it('refuses a new value that is not an object rather than take it for no change', () => {
    expect(() => update(made(), { notes: new Map() as unknown as Notes })).toThrow(ValidationError)
    expect(() => update(made(), { notes: null as unknown as Notes })).toThrow(ValidationError)
  })

  it('records content, label and notes changed at once in that order', () => {
    const after = update(made(), {
      control: arm('control', 2),
      label: 'new',
      notes: { goal: 'a' },
    })
    expect(changesOf(after)).toEqual(['create', 'update', 'label', 'notes'])
    expect(experiment(after).history.map((e) => e.revision)).toEqual([1, 2, 2, 2])
  })

  it('an archived experiment takes new notes', () => {
    const archived = archiveExperiment(made(), 'one', { at })
    expect(changesOf(update(archived, { notes: { goal: 'a' } }))).toContain('notes')
  })

  it('a notes entry on an archived experiment leaves the time it was archived', () => {
    const archived = archiveExperiment(made(), 'one', { at })
    const later = '2026-03-02T10:00:00.000Z'
    const after = updateExperiment(archived, 'one', { notes: { goal: 'a' } }, { at: later })
    expect(viewOf(experiment(after))).toMatchObject({ archivedAt: at, updatedAt: later })
  })

  it('continueFrom copies no notes', () => {
    const first = made({ goal: 'a' })
    const second = createExperiment(
      first,
      { name: 'two', control: arm('control'), variations: [arm('b')], continueFrom: 'one' },
      { at },
    )
    expect('notes' in second.experiments[1]!).toBe(false)
  })
})
