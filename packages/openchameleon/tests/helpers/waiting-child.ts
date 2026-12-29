// A program that waits for a store, run as its own process to see whether Node keeps it running.
// Run with one of: timeout, forever, gave-up, ready, listener, create, nobody. It awaits inside a function, as a server's
// `main` does, so nothing but a timer or a handle keeps it alive.
import { OpenChameleon } from '../../src/api/open-chameleon.js'
import type { IStorageAdapter } from '../../src/storage/adapter.js'

const mode = process.argv[2]
const storage: IStorageAdapter = {
  capabilities: { conditionalWrites: true },
  list: async () => {
    // A store that never answers, with nothing open that would keep Node running.
    if (mode === 'create' || mode === 'nobody') await new Promise(() => undefined)
    return mode === 'ready' ? { ok: true, entries: [] } : { ok: false, kind: 'unreachable' }
  },
  read: async () => ({ ok: false, kind: 'unreachable' }),
  write: async () => ({ ok: false, kind: 'unreachable' }),
}
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }

async function main(): Promise<void> {
  if (mode === 'create') {
    console.log('waiting')
    await OpenChameleon.create({ storage, logger: quiet })
    return
  }
  const chameleon = OpenChameleon.createInBackground({ storage, logger: quiet })
  if (mode === 'nobody') {
    chameleon.on('error', () => undefined)
    console.log('started')
  } else if (mode === 'listener') {
    chameleon.on('ready', () => console.log('ready'))
    console.log('waiting')
  } else if (mode === 'timeout') {
    await chameleon.waitUntilReady({ timeoutMs: 300 })
  } else if (mode === 'gave-up') {
    await chameleon.waitUntilReady({ timeoutMs: 100 }).catch(() => console.log('gave up'))
  } else {
    const waiting = chameleon.waitUntilReady(mode === 'ready' ? { timeoutMs: 600_000 } : {})
    console.log('waiting')
    await waiting
    await chameleon.waitUntilReady()
    console.log('ready')
  }
}

void main()
