/**
 * OpenChameleon — open-source, server-side-first A/B/n experimentation.
 *
 * This entry exports the runtime (`OpenChameleon.create` and the static `OpenChameleon.manage`, with
 * `getInstance`, `getVariation` and the management calls), the file storage adapter `file()`, the
 * typed errors and their codes, the split-table helpers of the deterministic assignment, and the
 * types of all of them. Storage adapter authors import `openchameleon/adapter-kit`, and their tests
 * `openchameleon/testing`.
 */
export { N_BUCKETS, resolveVariation, assertValidSplitTable } from './core/splits.js'
export {
  ChameleonError,
  ConflictError,
  InvalidSplitTableError,
  NotFoundError,
  StartupError,
  StorageError,
  ValidationError,
} from './core/errors.js'
export type {
  ChameleonErrorOptions,
  ConflictErrorCode,
  ErrorCode,
  NotFoundErrorCode,
  StartupErrorCode,
  StorageErrorCode,
  ValidationErrorCode,
} from './core/errors.js'
export type { JsonValue } from './core/json.js'
export type { SplitRange, SplitTable, VariationKey } from './core/types.js'
export { file } from './storage/file-adapter.js'
export type { FileAdapterOptions } from './storage/file-adapter.js'
export { OpenChameleon } from './api/open-chameleon.js'
export type {
  ArmInput,
  Chameleon,
  CreateExperimentOptions,
  CreateOptions,
  ErrorInfo,
  Experiment,
  ExperimentArm,
  ExperimentChanges,
  ExperimentRef,
  ExperimentSpec,
  ExperimentState,
  ExperimentsRead,
  ExposureEvent,
  GetVariationOptions,
  HistoryEntry,
  Hooks,
  Instance,
  InstanceOptions,
  LogCode,
  LogFields,
  LogLevel,
  Logger,
  ManageOptions,
  ManagementHandle,
  RefreshInfo,
  RuntimeStatus,
  StartInfo,
  Swapped,
  Variation,
  WriteOptions,
} from './runtime/types.js'
