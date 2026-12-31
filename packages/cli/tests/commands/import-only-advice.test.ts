/**
 * With `--only`, instances moved before are served from the prefix, so no line may send the operator
 * to another one, or tell them that the users of a left-out instance get the default.
 */
import { readdir, readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { actionOf, leftOutAction, unreadAction } from '@/import/advice.js'
import { skipOffer, type OfferFacts } from '@/import/skips.js'
import { wordingFor } from '@/import/wording.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld, type OldExperimentSpec } from '../helpers/old-bucket.js'

const AWAY =
  /new (empty )?prefix|another prefix|users (will )?get the default|imports the rest|--from-dir(?! and a new --map name)/i

/** Every reason code the import's own source holds. */
async function codes(): Promise<string[]> {
  const folder = new URL('../../src/import/', import.meta.url)
  const found = new Set<string>(['SOMETHING_THE_LIBRARY_REFUSES'])
  for (const name of (await readdir(folder)).filter((one) => one.endsWith('.ts'))) {
    const text = await readFile(new URL(name, folder), 'utf8')
    for (const [, code] of text.matchAll(/(?:code: |^ {2})'?([A-Z]+_[A-Z_]+)\b'?[:,]/gm)) {
      found.add(code as string)
    }
    for (const [, code] of text.matchAll(/code === '([A-Z_]+)'|code: '([A-Z_]+)'/g)) {
      if (code !== undefined) found.add(code)
    }
  }
  return [...found]
}

const facts = (shared: boolean | undefined, oneAtATime: boolean): OfferFacts => ({
  names: { folders: new Set(['a']), instances: [], paths: new Map(), unchecked: [] },
  served: new Map([['a', 'Main-1']]),
  theirs:
    shared === undefined
      ? new Map()
      : new Map([['a', { instance: 'a', experiment: 'mine', shared }]]),
  words: wordingFor(oneAtATime),
})

function advice(code: string, shared: boolean | undefined, oneAtATime: boolean): string[] {
  const known = facts(shared, oneAtATime)
  return [
    actionOf(code, 'a', known),
    leftOutAction(code, 'a', undefined, known),
    leftOutAction(code, 'a', { key: 'Old-2', inArchive: false }, known),
    unreadAction('a', known.names, known.words),
    skipOffer(known, 'a'),
  ]
}

describe('import --only: the advice for every reason', () => {
  it('finds the reasons there are', async () => {
    expect(await codes()).toEqual(
      expect.arrayContaining(['NAME_SHARED', 'NO_ROOM', 'EXPERIMENT_EXISTS', 'NAME_IN_MAP']),
    )
  })

  it('never leads away from the prefix', async () => {
    for (const code of await codes()) {
      for (const shared of [undefined, false, true]) {
        for (const line of advice(code, shared, true)) expect(line, code).not.toMatch(AWAY)
      }
    }
  })

  it('would be caught: a full import is told of a new prefix', async () => {
    expect((await codes()).flatMap((code) => advice(code, false, false)).join('\n')).toMatch(AWAY)
  })

  it('says nothing of deleting a document that may be another instance’s', () => {
    for (const code of ['NAME_SHARED', 'NO_ROOM', 'DOCUMENT_TOO_LARGE']) {
      expect(actionOf(code, 'a', facts(true, true)), code).not.toContain('delete its document')
    }
    expect(actionOf('NO_ROOM', 'a', facts(undefined, true))).toContain('delete its document')
  })
})

describe('import --only: what a report says', () => {
  const running = { activations: { [String(T.activated)]: null }, activatedAt: T.activated }
  const experiment = (name: string, splits = [50, 50]): OldExperimentSpec => ({
    name,
    id: 1,
    control: { name: 'Control', id: 1, data: { title: 'a' } },
    variations: [{ name: 'Variant', id: 2, data: { title: 'b' } }],
    splits,
    ...running,
  })
  let h: Harness
  beforeEach(async () => {
    h = await harness()
    await h.write('defaults.json', JSON.stringify({ shop: { title: '' } }))
  })
  afterEach(() => h.cleanup())

  const seed = (one: OldExperimentSpec) =>
    seedOld(h, '', 'shop', { active: `${one.name}-1`, experiments: [one] })
  const run = (...extra: string[]) =>
    h.run(
      'import',
      ...['--from-bucket', FAKE_BUCKET, '--bucket', FAKE_BUCKET, '--prefix', 'new/'],
      ...['--defaults', 'defaults.json', '--only', 'shop', ...extra],
    )

  it.each([
    ['an experiment that changed', experiment('Main', [70, 30]), 'EXPERIMENT_EXISTS'],
    ['another experiment live in the new store', experiment('Next'), 'ANOTHER_EXPERIMENT_LIVE'],
  ])('keeps the prefix for %s', async (_, later, code) => {
    seed(experiment('Main'))
    await run('--apply')
    seed(later)
    for (const extra of [[], ['--json']]) {
      const outcome = await run('--apply', ...extra)
      expect(outcome.code).toBe(1)
      expect(outcome.stdout).toContain(code)
      expect(outcome.stdout).not.toMatch(AWAY)
    }
  })

  it('says a live experiment left out stays on the old library', async () => {
    seed(experiment('Main'))
    const outcome = await run('--skip', 'shop')
    expect(outcome.stdout).toContain('stays on the old library')
    expect(outcome.stdout).not.toMatch(AWAY)
  })
})
