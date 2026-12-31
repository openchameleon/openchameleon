import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import type { Flags } from '../args.js'
import type { Target } from '../config/load.js'
import type { Io } from '../io.js'

/** What a command gives back: the same result as a JSON value and as text for a person. */
export interface Result {
  readonly json: unknown
  readonly text: string
  /** The exit code when it is not 0, for a result that is printed and still a failure. */
  readonly exitCode?: number
}

/** What a command can use. The store is opened (and the config read) only when `storage` is called. */
export interface Context {
  /** The arguments after the command word, flags removed. */
  readonly args: readonly string[]
  readonly json: boolean
  /** The `--operator` name: recorded in an experiment's history by commands that write. */
  readonly operator: string | undefined
  /** `--yes`: answers the confirmation of commands that change experiments; reads ignore it. */
  readonly yes: boolean
  /** The `--label` text, given only to `update`: the other commands are refused it before they run. */
  readonly label: string | undefined
  /** Every flag as parsed; `import` reads its own from here. */
  readonly flags: Flags
  readonly io: Io
  readonly storage: () => Promise<IStorageAdapter>
  /** Where that store is. */
  readonly target: () => Promise<Target>
}

/** One command of the table `run` dispatches on. */
export interface Command {
  readonly name: string
  /** The arguments as the usage line shows them, such as `<instance>`. */
  readonly usage: string
  readonly summary: string
  /** How many arguments it takes, at least and at most. */
  readonly arguments: { readonly min: number; readonly max: number }
  readonly run: (context: Context) => Promise<Result>
}
