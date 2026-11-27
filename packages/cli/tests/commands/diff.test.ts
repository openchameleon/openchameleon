import { afterEach, describe, expect, it } from 'vitest'
import { planText, type Plan } from '@/commands/change.js'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { arm } from '../helpers/seed.js'

const planOf = (field: string, before: unknown, after: unknown): Plan => ({
  summary: 'update',
  differences: [{ field, before, after }],
  confirm: null,
})

describe('planText', () => {
  it('shows a short change whole, on one line', () => {
    expect(planText(planOf('state', 'live', 'stopped'))).toEqual([
      'update',
      '  state: "live" -> "stopped"',
    ])
    expect(planText(planOf('splits', [50, 50], [60, 40]))).toEqual([
      'update',
      '  splits: [50,50] -> [60,40]',
    ])
  })

  it('shows a change at the very end of a large value, which a cut at the start would hide', () => {
    const before = { name: 'b', data: { k: 'A'.repeat(100000) } }
    const after = { name: 'b', data: { k: `${'A'.repeat(99999)}Z` } }
    const [, line = ''] = planText(planOf('variations.b', before, after))
    expect(line.startsWith('  variations.b.data.k: ')).toBe(true)
    const [was = '', now = ''] = line.slice('  variations.b.data.k: '.length).split(' -> ')
    expect(was).not.toBe(now)
    expect(now).toContain('AZ"')
    expect(was).not.toContain('Z')
    expect(line.length).toBeLessThan(800)
  })

  it('shows a change in the middle of a large value with its surroundings', () => {
    const text = (middle: string): string => `${'a'.repeat(5000)}${middle}${'b'.repeat(5000)}`
    const [, line = ''] = planText(
      planOf(
        'control',
        { name: 'c', data: { k: text('1') } },
        { name: 'c', data: { k: text('2') } },
      ),
    )
    expect(line).toContain(`aaa1bbb`)
    expect(line).toContain(`aaa2bbb`)
    expect(line).toContain('…')
    expect(line.length).toBeLessThan(800)
  })

  it('names the array element that changed in a large payload', () => {
    const items = (value: string): string[] =>
      Array.from({ length: 5000 }, (_, i) => (i === 4321 ? value : 'x'))
    const lines = planText(
      planOf(
        'control',
        { name: 'c', data: { items: items('x') } },
        { name: 'c', data: { items: items('y') } },
      ),
    )
    expect(lines).toEqual(['update', '  control.data.items[4321]: "x" -> "y"'])
  })

  it('lists each place that differs, and counts the rest past twenty', () => {
    const before = { data: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 0])) }
    const after = { data: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 1])) }
    const lines = planText(planOf('control', before, after))
    expect(lines).toHaveLength(1 + 20 + 1)
    expect(lines[1]).toBe('  control.data.k0: 0 -> 1')
    expect(lines.at(-1)).toBe('  control: ... and 180 more changes (--json lists every one)')
  })

  it('shows an added key and a removed one', () => {
    const big = 'q'.repeat(400)
    const lines = planText(planOf('control', { data: { old: big } }, { data: { fresh: big } }))
    expect(lines.some((line) => line.startsWith('  control.data.old: "qqq'))).toBe(true)
    expect(lines.some((line) => line.includes('control.data.fresh: null -> "qqq'))).toBe(true)
  })

  it('makes the field, the path and the values safe to print', () => {
    const lines = planText(
      planOf('variations.a\u001b[2J', { 'k‮': 'x'.repeat(400) }, { 'k‮': 'y\u001b'.repeat(200) }),
    )
    const text = lines.join('\n')
    expect(
      text.includes(String.fromCharCode(0x1b)) || text.includes(String.fromCharCode(0x202e)),
    ).toBe(false)
    expect(text).toContain('variations.a?[2J.k?')
  })

  it('cuts a value that is itself new and long, at its start', () => {
    const [, line = ''] = planText(planOf('experiment', null, { text: 'z'.repeat(2000) }))
    expect(line.startsWith('  experiment: null -> {"text":"zzz')).toBe(true)
    expect(line.endsWith('…')).toBe(true)
    expect(line.length).toBeLessThan(400)
  })
})

describe('the diff of a real update', () => {
  let h: Harness
  afterEach(() => h.cleanup())

  it('shows the one character that changed in a 100,000-character payload', async () => {
    h = await harness()
    await h.config({ dev: { bucket: FAKE_BUCKET } })
    const handle = await h.manage('paywall')
    await handle.createExperiment(
      { name: 'big' },
      arm('control', { k: 'A'.repeat(100000) }),
      [arm('b')],
      [50, 50],
    )
    await handle.activateExperiment({ name: 'big' })
    await h.write(
      'big.json',
      JSON.stringify({ control: { name: 'control', data: { k: `${'A'.repeat(99999)}Z` } } }),
    )
    const terminal = h.terminal('n')
    const out = await h.run('update', 'paywall', 'big', 'big.json')
    expect(out.code).toBe(1)
    expect(terminal.questions).toHaveLength(1)
    expect(out.stderr).toContain('control.data.k: ')
    expect(out.stderr).toContain('AZ"')
    expect(out.stderr.length).toBeLessThan(1500)
    const json = await h.run('update', 'paywall', 'big', 'big.json', '--json')
    // --json carries the whole value, unshortened.
    expect(json.stdout).toContain('A'.repeat(99999))
  })
})
