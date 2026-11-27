import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { ask, hasTerminal } from '@/prompt.js'

function streams(): { input: PassThrough; output: PassThrough; written: () => string } {
  const input = new PassThrough()
  const output = new PassThrough()
  let text = ''
  output.on('data', (chunk: Buffer) => (text += chunk.toString()))
  return { input, output, written: () => text }
}

describe('ask', () => {
  it('writes the question and resolves to the first line typed', async () => {
    const { input, output, written } = streams()
    const answer = ask(input, output, 'Proceed? ')
    input.write('yes\nsecond line\n')
    expect(await answer).toBe('yes')
    expect(written()).toBe('Proceed? ')
  })

  it('resolves to an empty line when the input ends before an answer', async () => {
    const { input, output } = streams()
    const answer = ask(input, output, 'Proceed? ')
    input.end()
    expect(await answer).toBe('')
  })
})

describe('hasTerminal', () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
    [undefined, true, false],
    [true, undefined, false],
    [undefined, undefined, false],
  ])('standard input %s and standard error %s: %s', (input, error, expected) => {
    expect(hasTerminal(input, error)).toBe(expected)
  })
})
