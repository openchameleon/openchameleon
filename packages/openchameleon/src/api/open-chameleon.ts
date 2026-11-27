import { openManagement } from '../runtime/management.js'
import { Runtime } from '../runtime/runtime.js'
import type { Chameleon, CreateOptions, ManageOptions, ManagementHandle } from '../runtime/types.js'

/** The entry point of the library. Importing the package does nothing; `create` does the work. */
export const OpenChameleon = {
  /**
   * Load every instance's document from the store and resolve once the configuration is in
   * memory, then keep it fresh in the background. Rejects with a `StartupError` when the store
   * cannot be reached or read, or a stored document is invalid.
   */
  create(options: CreateOptions): Promise<Chameleon> {
    return Runtime.start(options)
  },

  /**
   * The management calls for one instance, for code that has no default to give: the CLI, admin
   * scripts and CI jobs. It reads only that instance's document, lists nothing, starts no timer and
   * warns about nothing. Rejects with a `StartupError` when the store cannot be read or the document
   * is invalid. Payloads written through it are not shape-checked; every server checks them on load.
   */
  manage(name: string, options: ManageOptions): Promise<ManagementHandle> {
    return openManagement(name, options)
  },
} as const
