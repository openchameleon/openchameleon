import { describe, expect, it } from 'vitest'
import { COMMANDS } from '@/commands/index.js'
import type { Command } from '@/commands/command.js'
import { usageText } from '@/usage.js'

/** The line of the help text that starts with `openchameleon <name>`. */
const lineOf = (text: string, command: Command): string =>
  text.split('\n').find((line) => line.startsWith(`  openchameleon ${command.name} `)) ??
  text.split('\n').find((line) => line.startsWith(`  openchameleon ${command.name}`)) ??
  ''

const leftOf = (command: Command): string =>
  `openchameleon ${command.name}${command.usage === '' ? '' : ` ${command.usage}`}`

describe('the help text', () => {
  it('keeps at least two spaces between every command and its summary', () => {
    const text = usageText(COMMANDS)
    for (const command of COMMANDS) {
      const line = lineOf(text, command)
      expect(line.startsWith(`  ${leftOf(command)}  `), command.name).toBe(true)
      expect(line.endsWith(command.summary), command.name).toBe(true)
      expect(line.slice(2 + leftOf(command).length).trim(), command.name).toBe(command.summary)
    }
  })

  it('starts every summary in the same column', () => {
    const text = usageText(COMMANDS)
    const columns = new Set(
      COMMANDS.map((command) => lineOf(text, command).indexOf(command.summary)),
    )
    expect(columns.size).toBe(1)
  })

  it('stays separated however long a command gets', () => {
    const long: Command = {
      name: 'a-very-long-command-name',
      usage: '<instance> <experiment> <another-argument> <and-one-more> [optional]',
      summary: 'does a thing',
      arguments: { min: 0, max: 0 },
      run: () => Promise.reject(new Error('not run')),
    }
    const text = usageText([...COMMANDS, long])
    const line = lineOf(text, long)
    expect(line).toBe(`  ${leftOf(long)}  does a thing`)
    for (const command of COMMANDS) {
      expect(lineOf(text, command).startsWith(`  ${leftOf(command)} `), command.name).toBe(true)
      expect(lineOf(text, command).indexOf(command.summary)).toBe(line.indexOf('does a thing'))
    }
  })
})
