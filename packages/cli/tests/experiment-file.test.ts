import { describe, expect, it } from 'vitest'
import { checkExperimentFile } from '@/experiment-file.js'

const arm = (name: string) => ({ name, data: { a: 1 } })
const valid = { name: 'e', control: arm('control'), variations: [arm('v')], splits: [50, 50] }

describe('the experiment file shape', () => {
  it('accepts the documented file and keeps every field', () => {
    const file = checkExperimentFile({
      ...valid,
      label: 'L',
      unit: 'account',
      continueFrom: 'old',
      control: { ...arm('control'), locales: { es: { a: 2 } } },
    })
    expect(file).toEqual({
      name: 'e',
      label: 'L',
      unit: 'account',
      continueFrom: 'old',
      control: { name: 'control', data: { a: 1 }, locales: { es: { a: 2 } } },
      variations: [{ name: 'v', data: { a: 1 } }],
      splits: [50, 50],
    })
  })

  it('takes a file with continueFrom and no splits, which the earlier experiment supplies', () => {
    const file = { ...valid, splits: undefined, continueFrom: 'old' }
    expect(checkExperimentFile(file)).not.toHaveProperty('splits')
  })

  it('accepts null as an arm payload', () => {
    expect(
      checkExperimentFile({ ...valid, control: { name: 'control', data: null } }).control.data,
    ).toBeNull()
  })

  it.each([
    ['not an object', [], 'the file must hold a JSON object'],
    ['null', null, 'the file must hold a JSON object'],
    ['an unknown field', { ...valid, split: [1] }, "unknown field 'split'"],
    ['no name', { ...valid, name: undefined }, "'name' is required"],
    ['a numeric name', { ...valid, name: 3 }, "'name' must be a string"],
    ['a numeric label', { ...valid, label: 3 }, "'label' must be a string"],
    ['no control', { ...valid, control: undefined }, "'control' is required"],
    ['a control that is not an object', { ...valid, control: 'c' }, "'control' must be an object"],
    ['an arm with no name', { ...valid, control: { data: 1 } }, "'control.name' is required"],
    ['an arm with no data', { ...valid, control: { name: 'c' } }, "'control.data' is required"],
    [
      'an arm with an unknown field',
      { ...valid, control: { ...arm('c'), extra: 1 } },
      "unknown field 'control.extra'",
    ],
    [
      'locales that are not an object',
      { ...valid, control: { ...arm('c'), locales: [] } },
      "'control.locales' must be an object",
    ],
    [
      'variations that are not an array',
      { ...valid, variations: {} },
      "'variations' is required and must be an array",
    ],
    [
      'a bad second variation',
      { ...valid, variations: [arm('v'), { name: 'w' }] },
      "'variations[1].data' is required",
    ],
    [
      'splits that are not an array, even with continueFrom',
      { ...valid, splits: 50, continueFrom: 'old' },
      "leave 'splits' out: with continueFrom it comes from the earlier experiment",
    ],
    [
      'null splits with continueFrom',
      { ...valid, splits: null, continueFrom: 'old' },
      "leave 'splits' out: with continueFrom it comes from the earlier experiment",
    ],
    [
      'splits that are not an array',
      { ...valid, splits: 50 },
      "'splits' is required and must be an array",
    ],
  ])('refuses %s', (_name, value, message) => {
    expect(() => checkExperimentFile(value)).toThrow(message)
  })
})
