// A child process for the two-writer test: it runs a compare-and-set loop on one counter document
// through its own file adapter, then reports how many increments it made and how often it retried.
//
// Diagnostic: the file adapter folds every file-system error it does not name into `'failed'`, so a
// bare failure says nothing. Before the adapter is imported, the `node:fs/promises` functions it uses
// are wrapped to remember the last rejected calls (function and error code) and to count how often a
// file opened by the reader had been replaced by the time it was checked (as a streak of consecutive
// mismatches, so a read that ran out of retries stands out from survived ones). When a read or write fails
// for a reason other than a conflict, the error thrown here carries that record.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

interface Rejection {
  fn: string
  code: string
}

const RING_SIZE = 20
const rejections: Rejection[] = []
let calls = 0
let streak = 0
let maxStreak = 0
let totalMismatches = 0
let lastOpened: { dev: number; ino: number } | undefined

function record(fn: string, error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code
  // A missing file at unlink is routine in a race between writers; recording it would bury real errors.
  if (fn === 'unlink' && code === 'ENOENT') return
  rejections.push({ fn, code: typeof code === 'string' ? code : 'no-code' })
  if (rejections.length > RING_SIZE) rejections.shift()
}

function note(fn: string, value: unknown): void {
  if (fn === 'handle.stat') lastOpened = value as { dev: number; ino: number }
  else if (fn === 'lstat' && lastOpened !== undefined) {
    const named = value as { dev: number; ino: number }
    if (named.dev !== lastOpened.dev || named.ino !== lastOpened.ino) {
      streak += 1
      totalMismatches += 1
      maxStreak = Math.max(maxStreak, streak)
    } else streak = 0
    lastOpened = undefined
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function wrap<F extends (...args: any[]) => Promise<any>>(fn: string, original: F): F {
  return (async (...args: unknown[]) => {
    calls += 1
    // A handle closed after its stat but before an lstat (an early return) ends the streak.
    if (fn === 'handle.close' && lastOpened !== undefined) {
      lastOpened = undefined
      streak = 0
    }
    try {
      const value: unknown = await original(...args)
      note(fn, value)
      return value
    } catch (error) {
      record(fn, error)
      throw error
    }
  }) as F
}

const HANDLE_METHODS = ['stat', 'read', 'readFile', 'writeFile', 'sync', 'close'] as const
const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
const plainOpen = promises.open as (...args: unknown[]) => Promise<Record<string, unknown>>
promises.open = wrap('open', async (...args: unknown[]) => {
  const handle = await plainOpen(...args)
  for (const method of HANDLE_METHODS) {
    const original = handle[method] as (...a: unknown[]) => Promise<unknown>
    handle[method] = wrap(`handle.${method}`, original.bind(handle))
  }
  return handle
})
for (const name of ['lstat', 'stat', 'readFile', 'rename', 'link', 'unlink', 'readdir']) {
  const original = promises[name]
  if (original !== undefined) promises[name] = wrap(name, original)
}
syncBuiltinESMExports()

const { file } = await import('../../src/storage/file-adapter.js')

/** The failure, with what the file system refused and how often a replaced file was seen. */
function diagnose(what: string, result: unknown, key: string): Error {
  return new Error(
    `${what} failed for ${key}: ${JSON.stringify(result)}; fs calls seen ${String(calls)}; ` +
      `inode-mismatch streak now ${String(streak)}, max ${String(maxStreak)}, total ${String(totalMismatches)}; last rejected calls ` +
      JSON.stringify(rejections),
  )
}

const [dir, name, count] = process.argv.slice(2)
if (dir === undefined || name === undefined || count === undefined) throw new Error('bad arguments')

const adapter = file({ dir })
const key = `${name}.json`
const maxBytes = 1024
let done = 0
let conflicts = 0

while (done < Number(count)) {
  const read = await adapter.read(key, { maxBytes })
  if (!read.ok || read.status !== 'found') throw diagnose('read', read, key)
  const counter = (JSON.parse(new TextDecoder().decode(read.bytes)) as { counter: number }).counter
  const written = await adapter.write(
    key,
    new TextEncoder().encode(JSON.stringify({ counter: counter + 1 })),
    read.version,
  )
  if (written.ok) done += 1
  else if (written.kind === 'conflict') conflicts += 1
  else throw diagnose('write', written, key)
}
process.send?.({ done, conflicts })
