import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import type { Target } from './config/load.js'
import type { SourceClient } from './import/s3-source.js'

/** Where output goes and what the process looks like: everything `run` takes from the outside. */
export interface Io {
  readonly stdout: { write(text: string): unknown }
  readonly stderr: { write(text: string): unknown }
  /** The folder relative paths and the default config file are read from. */
  readonly cwd: string
  /**
   * The environment variables the CLI reads. `OPENCHAMELEON_OPERATOR` is the operator of a write
   * when `--operator` is not given.
   */
  readonly env?: { readonly OPENCHAMELEON_OPERATOR?: string | undefined }
  /**
   * Asks one question on the terminal and resolves to the answer line. Present only when there is a
   * terminal to ask on (standard input and standard error are both one); absent, a command that
   * needs a yes refuses instead of waiting.
   */
  readonly prompt?: (question: string) => Promise<string>
  /** Builds the storage adapter for a target; the default is the S3 adapter. Tests pass a mocked client. */
  readonly storage?: (target: Target) => IStorageAdapter
  /** Builds the client `import` reads the old bucket with; the default is a client from the usual AWS sources. Tests pass a mocked client. */
  readonly sourceClient?: (target: Target) => SourceClient
  /** The time in milliseconds since the epoch; the default is the system clock. Tests pass a fixed one. */
  readonly now?: () => number
}
