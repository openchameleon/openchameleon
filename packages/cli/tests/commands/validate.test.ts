import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { experimentFile, harness, type Harness } from '../helpers/harness.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(() => h.cleanup())

describe('validate', () => {
  it('passes a valid file and says what it did not check', async () => {
    await h.write('e.json', experimentFile())
    const out = await h.run('validate', 'e.json')
    expect(out).toMatchObject({ code: 0, stderr: '' })
    expect(out.stdout).toBe(
      "ok: 'paywall-2026' passes every check create makes on a file\n" +
        'not checked: the payload shape (the instance default or its validate lives in your code)\n',
    )
  })

  it('prints a JSON result with --json', async () => {
    await h.write('e.json', experimentFile())
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toEqual({
      ok: true,
      name: 'paywall-2026',
      notChecked: ['the payload shape (the instance default or its validate lives in your code)'],
    })
  })

  it('needs no config file and touches no store', async () => {
    await h.write('e.json', experimentFile())
    await h.run('validate', 'e.json')
    expect(h.targets).toEqual([])
    expect(h.fake.calls).toEqual([])
  })

  it('also says that continueFrom is not compared with the earlier experiment', async () => {
    await h.write('e.json', experimentFile({ continueFrom: 'paywall-2025', splits: undefined }))
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.code).toBe(0)
    expect(out.json()).toMatchObject({
      notChecked: [expect.any(String), expect.stringContaining("'paywall-2025'")],
    })
  })
})

describe('validate with continueFrom and a unit', () => {
  it('passes a file whose unit is not the default: the stand-in earlier experiment shares it', async () => {
    await h.write(
      'e.json',
      experimentFile({ unit: 'account', continueFrom: 'paywall-2025', splits: undefined }),
    )
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(0)
  })
})

describe('validate with continueFrom and no variations', () => {
  it('says the arms must match the earlier experiment, not that a split needs two', async () => {
    await h.write(
      'e.json',
      experimentFile({ continueFrom: 'paywall-2025', variations: [], splits: undefined }),
    )
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('must match the earlier experiment')
    expect(out.stderr).toContain('(CONTINUE_FROM_MISMATCH)')
  })
})

describe('validate counts the arms of a continueFrom file once', () => {
  it.each([[[]], [['--default', 'd.json']]])(
    'passes a payload over half the size limit %s',
    async (flags) => {
      await h.write('d.json', JSON.stringify({ copy: '' }))
      await h.write(
        'e.json',
        experimentFile({
          continueFrom: 'paywall-2025',
          control: { name: 'control', data: { copy: 'x'.repeat(600_000) } },
          variations: [{ name: 'slideshow', data: { copy: '' } }],
          splits: undefined,
        }),
      )
      expect(await h.run('validate', 'e.json', ...flags)).toMatchObject({ code: 0 })
    },
  )
})

describe('validate refuses (exit 1) what create would refuse, with the library code', () => {
  it.each([
    ['an invalid experiment name', { name: 'Paywall 2026' }, 'INVALID_NAME'],
    ['splits that do not add to 100', { splits: [50, 40] }, 'INVALID_SPLIT_TABLE'],
    ['a fractional split', { splits: [50.5, 49.5] }, 'INVALID_SPLIT_TABLE'],
    ['one arm only', { splits: [100], variations: [] }, 'INVALID_SPLIT_TABLE'],
    ['splits given with continueFrom', { continueFrom: 'paywall-2025' }, 'CONTINUE_FROM_MISMATCH'],
    [
      'a locale one arm lacks',
      { control: { name: 'control', data: { a: 1 } } },
      'LOCALES_INCOMPLETE',
    ],
    [
      'a continueFrom that is not a name',
      { continueFrom: 'Not A Name', splits: undefined },
      'INVALID_NAME',
    ],
  ])('%s', async (_name, over, code) => {
    await h.write('e.json', experimentFile(over))
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.code).toBe(1)
    expect(out.json()).toMatchObject({ error: { code, exitCode: 1 } })
  })

  it('an experiment that continues itself, in words that say so', async () => {
    await h.write('e.json', experimentFile({ continueFrom: 'paywall-2026' }))
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toBe(
      "error: 'continueFrom' must name an earlier experiment, not the experiment itself (INVALID_FILE)\n",
    )
  })

  it('a document over the size limit, as DOCUMENT_TOO_LARGE', async () => {
    const big = {
      name: 'control',
      data: { text: 'x'.repeat(1_100_000) },
      locales: { es: { text: 'x' } },
    }
    await h.write('e.json', experimentFile({ control: big }))
    const out = await h.run('validate', 'e.json', '--json')
    expect(out.code).toBe(1)
    expect(out.json()).toMatchObject({ error: { code: 'DOCUMENT_TOO_LARGE' } })
  })

  it('a file that is not JSON, in words', async () => {
    await h.write('e.json', '{ name: ')
    const out = await h.run('validate', 'e.json')
    expect(out).toMatchObject({ code: 1, stdout: '' })
    expect(out.stderr).toBe("error: 'e.json' is not valid JSON (INVALID_FILE)\n")
  })

  it('a file of the wrong shape, naming the field', async () => {
    await h.write('e.json', experimentFile({ splits: undefined }))
    const out = await h.run('validate', 'e.json')
    expect(out.code).toBe(1)
    expect(out.stderr).toContain("'splits' is required")
  })

  it('and writes nothing anywhere', async () => {
    await h.write('e.json', experimentFile({ splits: [1, 1] }))
    await h.run('validate', 'e.json')
    expect(h.fake.calls).toEqual([])
  })
})

describe('validate is used wrongly (exit 64)', () => {
  it('with no file argument', async () => {
    const out = await h.run('validate')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe(
      'error: missing an argument: usage is openchameleon validate <file> (USAGE)\n',
    )
  })

  it('with a file that does not exist', async () => {
    const out = await h.run('validate', 'nope.json')
    expect(out.code).toBe(64)
    expect(out.stderr).toBe("error: cannot read the file 'nope.json' (USAGE)\n")
  })

  it('with two files', async () => {
    expect((await h.run('validate', 'a.json', 'b.json')).code).toBe(64)
  })
})
