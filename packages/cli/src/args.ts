import { parseArgs } from 'node:util'
import { UsageError } from './errors.js'

/** The flags of every command, parsed together. `run.ts` refuses most that a command does not take. */
export interface Flags {
  readonly json: boolean
  readonly yes: boolean
  readonly help: boolean
  readonly version: boolean
  readonly config?: string
  readonly env?: string
  readonly bucket?: string
  readonly endpoint?: string
  readonly prefix?: string
  readonly operator?: string
  readonly label?: string
  /** `create` and `update`: the notes the `--note key=value` flags give. */
  readonly notes?: { readonly [key: string]: string }
  /** `update` only: remove every note. */
  readonly clearNotes?: true
  /** `show` only: keep the experiments in this state. */
  readonly state?: string
  /** `show` only: keep the experiments whose name or label contains this text. */
  readonly search?: string
  /** `validate`, `create`, `update` and `explain`: the value the code passes as `default`. */
  readonly default?: string
  /** `import` only. */
  readonly apply: boolean
  readonly fromBucket?: string
  readonly fromPrefix?: string
  readonly fromRegion?: string
  readonly fromEndpoint?: string
  readonly fromDir?: string
  readonly defaults?: string
  readonly map?: string
  /** `import` only: old instances to leave out on purpose. */
  readonly skip?: readonly string[]
  /** `import` only: the old instances the run is about; all of them without it. */
  readonly only?: readonly string[]
  /** `import` only: old instances whose application passes its own `validate`. */
  readonly customValidate?: readonly string[]
  /** `import` only: a file of ids to compare old and new assignment with. */
  readonly checkIds?: string
}

/** What the command line said: the command word, the arguments after it, and the flags. */
export interface Parsed {
  readonly command: string | undefined
  readonly positionals: readonly string[]
  readonly flags: Flags
}

const OPTIONS = {
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  config: { type: 'string' },
  env: { type: 'string' },
  bucket: { type: 'string' },
  endpoint: { type: 'string' },
  prefix: { type: 'string' },
  operator: { type: 'string' },
  label: { type: 'string' },
  note: { type: 'string', multiple: true },
  'clear-notes': { type: 'boolean' },
  state: { type: 'string' },
  search: { type: 'string' },
  default: { type: 'string' },
  apply: { type: 'boolean' },
  'from-bucket': { type: 'string' },
  'from-prefix': { type: 'string' },
  'from-region': { type: 'string' },
  'from-endpoint': { type: 'string' },
  'from-dir': { type: 'string' },
  defaults: { type: 'string' },
  map: { type: 'string' },
  skip: { type: 'string', multiple: true },
  'check-ids': { type: 'string' },
  'custom-validate': { type: 'string', multiple: true },
  only: { type: 'string', multiple: true },
} as const

/** The flags that take a value, which may not be empty (an empty `--prefix` or `--from-prefix` is the way to say none). */
const NEEDS_VALUE = [
  'config',
  'env',
  'bucket',
  'endpoint',
  'operator',
  'state',
  'search',
  'from-bucket',
  'from-region',
  'from-endpoint',
  'from-dir',
  'default',
  'defaults',
  'map',
  'check-ids',
] as const

/** The notes of the `--note` flags, each split at its first '='. A refusal never shows what was typed. */
function notesOf(given: readonly string[]): { readonly [key: string]: string } {
  const notes = new Map<string, string>()
  for (const word of given) {
    const at = word.indexOf('=')
    if (at === -1) throw new UsageError("option '--note' takes key=value")
    const key = word.slice(0, at)
    if (notes.has(key)) throw new UsageError("option '--note' gives one key twice")
    notes.set(key, word.slice(at + 1))
  }
  // fromEntries, so that a key such as __proto__ is an own key for the library to refuse.
  return Object.fromEntries(notes)
}

/** The command word of a line the strict parser refused. */
function commandOf(argv: readonly string[]): string | undefined {
  return parseArgs({ args: [...argv], options: OPTIONS, strict: false }).positionals[0]
}

function usageOf(error: unknown, argv: readonly string[]): UsageError {
  const message = error instanceof Error ? error.message : String(error)
  const unknown = /Unknown option '([^']+)'/.exec(message)
  if (unknown !== null) {
    // `explain` takes a user's id, which is never printed: one that starts with '-' reads as an option.
    return new UsageError(
      commandOf(argv) === 'explain'
        ? "unknown option, not shown in case it is the id: an id that starts with '-' goes after '--'"
        : `unknown option '${unknown[1]}'`,
    )
  }
  const missing = /Option '(--[a-z-]+)(?: <value>)?' argument missing/.exec(message)
  if (missing !== null) return new UsageError(`option '${missing[1]}' needs a value`)
  return new UsageError(message.split('. ')[0] ?? message)
}

/** Read the command line with Node's own parser. Throws `UsageError` for anything it cannot read. */
export function parseArguments(argv: readonly string[]): Parsed {
  let parsed
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true })
  } catch (error) {
    throw usageOf(error, argv)
  }
  const { values, positionals } = parsed
  for (const name of NEEDS_VALUE) {
    if (values[name] === '') throw new UsageError(`option '--${name}' needs a value`)
  }
  for (const name of ['note', 'only', 'skip', 'custom-validate'] as const) {
    if (values[name]?.some((value) => value === '') === true) {
      throw new UsageError(`option '--${name}' needs a value`)
    }
  }
  const [command, ...rest] = positionals
  const flags: Flags = {
    json: values.json === true,
    yes: values.yes === true,
    help: values.help === true,
    version: values.version === true,
    ...(values.config === undefined ? {} : { config: values.config }),
    ...(values.env === undefined ? {} : { env: values.env }),
    ...(values.bucket === undefined ? {} : { bucket: values.bucket }),
    ...(values.endpoint === undefined ? {} : { endpoint: values.endpoint }),
    ...(values.prefix === undefined ? {} : { prefix: values.prefix }),
    ...(values.operator === undefined ? {} : { operator: values.operator }),
    ...(values.label === undefined ? {} : { label: values.label }),
    ...(values.note === undefined ? {} : { notes: notesOf(values.note) }),
    ...(values['clear-notes'] === true ? { clearNotes: true as const } : {}),
    ...(values.state === undefined ? {} : { state: values.state }),
    ...(values.search === undefined ? {} : { search: values.search }),
    ...(values.default === undefined ? {} : { default: values.default }),
    apply: values.apply === true,
    ...(values['from-bucket'] === undefined ? {} : { fromBucket: values['from-bucket'] }),
    ...(values['from-prefix'] === undefined ? {} : { fromPrefix: values['from-prefix'] }),
    ...(values['from-region'] === undefined ? {} : { fromRegion: values['from-region'] }),
    ...(values['from-endpoint'] === undefined ? {} : { fromEndpoint: values['from-endpoint'] }),
    ...(values['from-dir'] === undefined ? {} : { fromDir: values['from-dir'] }),
    ...(values.defaults === undefined ? {} : { defaults: values.defaults }),
    ...(values.map === undefined ? {} : { map: values.map }),
    ...(values.skip === undefined ? {} : { skip: values.skip }),
    ...(values.only === undefined ? {} : { only: values.only }),
    ...(values['check-ids'] === undefined ? {} : { checkIds: values['check-ids'] }),
    ...(values['custom-validate'] === undefined
      ? {}
      : { customValidate: values['custom-validate'] }),
  }
  return { command, positionals: rest, flags }
}
