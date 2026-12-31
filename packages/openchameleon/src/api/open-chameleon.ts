import { openManagement } from '../runtime/management.js'
import { Runtime } from '../runtime/runtime.js'
import type { JsonValue } from '../core/json.js'
import type { Chameleon, CreateOptions, ManageOptions, ManagementHandle } from '../runtime/types.js'

/**
 * The entry point of the library. Importing the package does nothing; `create` and
 * `createInBackground` do the work.
 */
export const OpenChameleon = {
  /**
   * Load every instance's document from the store and resolve once the configuration is in
   * memory, then keep it fresh in the background. Rejects with a `StartupError` when the store
   * cannot be reached or read, or a stored document is invalid. The process keeps running while it
   * loads.
   */
  create(options: CreateOptions): Promise<Chameleon> {
    return Runtime.start(options)
  },

  /**
   * Return at once and load in the background; the store is first called after this has returned.
   * Until an instance is loaded, `getVariation` serves its default and records no exposure.
   * A store that cannot be read, or a document that is refused, rejects nothing: what loaded is
   * served, the rest is tried again at each refresh, and the `error` event and the log say why.
   * Await `waitUntilReady()` or listen for `ready` to know when everything is loaded. Invalid options
   * throw here, with the errors `create` rejects with.
   */
  createInBackground(options: CreateOptions): Chameleon {
    return Runtime.startInBackground(options)
  },

  /**
   * The management calls for one instance, for code that manages without serving: the CLI, admin
   * scripts and CI jobs. It reads only that instance's document, lists nothing, starts no timer and
   * warns about nothing. Rejects with a `StartupError` when the store cannot be read or the document
   * is invalid. With a `default` or a `validate`, a payload that `createExperiment` or
   * `updateExperiment` would write is checked as on an instance (`INVALID_PAYLOAD`); without either
   * it is not checked, and every server checks it on load.
   */
  manage<T = JsonValue>(name: string, options: ManageOptions<T>): Promise<ManagementHandle<T>> {
    return openManagement(name, options)
  },
} as const
