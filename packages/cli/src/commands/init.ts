import { StartupError, StorageError } from 'openchameleon'
import { probeStaleWrite, type StaleWriteProbeResult } from 'openchameleon/testing'
import { safe } from '../text.js'
import type { Command } from './command.js'

/** The probe's key, as the store sees it under the configured prefix; named in the result. */
const PROBE_FILE = '.openchameleon-init'

type Failed = Extract<StaleWriteProbeResult, { ok: false }>

/** The error for a probe that did not pass: every one is a store problem, exit 4. */
function failureOf(result: Failed): StartupError | StorageError {
  if (result.problem === 'adapterFailed') {
    if (result.failure === 'accessDenied') {
      return new StartupError(
        'STORE_ACCESS_DENIED',
        `the store refused the probe: the credentials need read and write on the prefix (${result.reason})`,
      )
    }
    if (result.failure === 'unreachable') {
      return new StartupError(
        'STORE_UNREACHABLE',
        `the store could not be reached: check the bucket name and region (${result.reason})`,
      )
    }
    return new StorageError('STORAGE_FAILED', `the probe could not finish: ${result.reason}`)
  }
  if (result.problem === 'unexpectedResult') {
    return new StorageError(
      'STORAGE_FAILED',
      `the store answered the probe in a way a store should not, so whether it honours conditional writes is not known: ${result.reason}`,
    )
  }
  return new StorageError(
    'CONDITIONAL_WRITES_UNSUPPORTED',
    `the store does not honour conditional writes, so OpenChameleon cannot write to it safely: ${result.reason}`,
  )
}

export const init: Command = {
  name: 'init',
  usage: '',
  summary:
    'run once at setup: check the store is reachable and honours conditional writes (writes only .openchameleon-init)',
  arguments: { min: 0, max: 0 },
  async run({ storage }) {
    const adapter = await storage()
    // The adapter here is the one every command uses and it owns the prefix, so the probe lands under
    // the configured prefix.
    const result = await probeStaleWrite(adapter)
    if (!result.ok) throw failureOf(result)
    return {
      json: { ok: true, probeFile: PROBE_FILE, conditionalWrites: true },
      text: [
        'ok: the store is reachable and honours conditional writes',
        `${safe(PROBE_FILE)} was written and stays in the store (nothing in OpenChameleon needs delete permission)`,
        'no instance document was touched',
      ].join('\n'),
    }
  },
}
