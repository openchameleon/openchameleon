import { parseArguments, type Flags } from './args.js'
import { COMMANDS } from './commands/index.js'
import type { Command, Context } from './commands/command.js'
import { resolveTarget } from './config/load.js'
import { EXIT, UsageError, failureOf } from './errors.js'
import type { Io } from './io.js'
import { createStorage } from './storage.js'
import { VERSION } from './version.js'
import { jsonText, quoted, safe } from './text.js'
import { usageText } from './usage.js'

/** The flags only `import` takes, with the spelling a user typed. */
const IMPORT_ONLY = [
  ['apply', 'apply'],
  ['fromBucket', 'from-bucket'],
  ['fromPrefix', 'from-prefix'],
  ['fromRegion', 'from-region'],
  ['fromEndpoint', 'from-endpoint'],
  ['fromDir', 'from-dir'],
  ['defaults', 'defaults'],
  ['map', 'map'],
  ['skip', 'skip'],
  ['only', 'only'],
  ['checkIds', 'check-ids'],
  ['customValidate', 'custom-validate'],
] as const satisfies readonly (readonly [keyof Flags, string])[]

/** The commands that check payloads against `--default`. */
const CHECKS_DEFAULT: ReadonlySet<string> = new Set(['validate', 'create', 'update', 'explain'])

/** `--default` (one instance) and `import`'s `--defaults` (all of them) are named for each other. */
function checkDefaultFlags(command: string, flags: Flags): void {
  const checks = CHECKS_DEFAULT.has(command)
  if (flags.defaults !== undefined && checks) {
    throw new UsageError(
      `--defaults is only for import: ${command} takes --default <file.json>, the default of one instance`,
    )
  }
  if (flags.default !== undefined && !checks) {
    throw new UsageError(
      command === 'import'
        ? 'import takes --defaults <file>, one file for every instance, not --default'
        : '--default is only for validate, create, update and explain',
    )
  }
}

/** The operator the environment names; an empty or blank value counts as not set. */
function operatorOf(env: Io['env']): string | undefined {
  const named = env?.OPENCHAMELEON_OPERATOR
  return named === undefined || named.trim() === '' ? undefined : named
}

function findCommand(word: string): Command {
  const command = COMMANDS.find((candidate) => candidate.name === word)
  if (command !== undefined) return command
  throw new UsageError(`unknown command ${quoted(word)}: run openchameleon --help for the list`)
}

function checkArguments(command: Command, args: readonly string[]): void {
  const { min, max } = command.arguments
  if (args.length >= min && args.length <= max) return
  const line = `openchameleon ${command.name}${command.usage === '' ? '' : ` ${command.usage}`}`
  throw new UsageError(
    `${args.length < min ? 'missing an argument' : 'too many arguments'}: usage is ${line}`,
  )
}

/**
 * Run one command line and return its exit code. Nothing here exits the process or reads the
 * environment: output, the working folder and the storage all come in through `io`.
 */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  let json = argv.includes('--json')
  let operatorFromEnv = false
  try {
    const { command: word, positionals, flags } = parseArguments(argv)
    json = flags.json
    if (flags.help) {
      const usage = usageText(COMMANDS)
      io.stdout.write(json ? `${jsonText({ usage })}\n` : usage)
      return EXIT.ok
    }
    if (flags.version) {
      io.stdout.write(json ? `${jsonText({ version: VERSION })}\n` : `${VERSION}\n`)
      return EXIT.ok
    }
    if (word === undefined)
      throw new UsageError('no command given: run openchameleon --help for the list')
    const command = findCommand(word)
    checkArguments(command, positionals)
    if (flags.label !== undefined && command.name !== 'update') {
      throw new UsageError('--label is only for update')
    }
    if (flags.notes !== undefined && command.name !== 'create' && command.name !== 'update') {
      throw new UsageError('--note is only for create and update')
    }
    if (flags.clearNotes && command.name !== 'update') {
      throw new UsageError('--clear-notes is only for update')
    }
    for (const option of ['state', 'search'] as const) {
      if (flags[option] !== undefined && command.name !== 'show') {
        throw new UsageError(`--${option} is only for show`)
      }
    }
    checkDefaultFlags(command.name, flags)
    if (command.name !== 'import') {
      const only = IMPORT_ONLY.find(([flag]) => flags[flag] !== undefined && flags[flag] !== false)
      if (only !== undefined) throw new UsageError(`--${only[1]} is only for import`)
    }
    operatorFromEnv = flags.operator === undefined && operatorOf(io.env) !== undefined
    let resolved: ReturnType<Context['target']> | undefined
    const target = (): ReturnType<Context['target']> => {
      resolved ??= (async () => {
        const found = await resolveTarget(flags, io.cwd)
        for (const warning of found.warnings) io.stderr.write(`warning: ${safe(warning)}\n`)
        return found.target
      })()
      return resolved
    }
    let opened: ReturnType<Context['storage']> | undefined
    const context: Context = {
      args: positionals,
      json,
      operator: flags.operator ?? operatorOf(io.env),
      yes: flags.yes,
      label: flags.label,
      flags,
      io,
      storage: () => {
        opened ??= (async () => (io.storage ?? createStorage)(await target()))()
        return opened
      },
      target,
    }
    const result = await command.run(context)
    io.stdout.write(`${json ? jsonText(result.json) : result.text}\n`)
    return result.exitCode ?? EXIT.ok
  } catch (error) {
    const found = failureOf(error)
    // The library names the field it refused; only here is it known where the value came from.
    const failure =
      operatorFromEnv && found.code === 'INVALID_NAME' && found.message.endsWith('.operator')
        ? { ...found, message: `${found.message}: it came from OPENCHAMELEON_OPERATOR` }
        : found
    if (json) {
      const body = {
        error: {
          code: failure.code,
          message: failure.message,
          exitCode: failure.exitCode,
          ...(failure.change === undefined ? {} : { change: failure.change }),
        },
      }
      io.stdout.write(`${jsonText(body)}\n`)
    } else {
      io.stderr.write(`error: ${safe(failure.message)} (${safe(failure.code)})\n`)
    }
    return failure.exitCode
  }
}
