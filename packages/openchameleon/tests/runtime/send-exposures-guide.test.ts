import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExposureEvent } from '@/runtime/types.js'
import { tsBlocksUnder } from '../helpers/ts-blocks.js'
import { doc, startHarness } from '../helpers/runtime-kit.js'

// The sender and the two destinations in guide/send-exposures.md are what teams copy, so this test takes
// them from the page and runs them. Their types are erased here; `pnpm check:examples` checks those.

const guide = (name: string): Promise<string> =>
  readFile(fileURLToPath(new URL(`../../../../guide/${name}`, import.meta.url)), 'utf8')
const firstSql = (page: string): string => /```sql\n([\s\S]*?)```/.exec(page)?.[1] ?? ''

type Send = (events: readonly ExposureEvent[]) => Promise<void>
interface Sender {
  add(event: ExposureEvent): void
  close(): Promise<void>
}
type MakeSender = (options: {
  send: Send
  size?: number
  everyMs?: number
  keep?: number
  warn?: (message: string, fields: { waiting: number; dropped: number }) => void
}) => Sender

let folder: string
let page: string
let exposureSender: MakeSender
let sendToCollector: Send
let sendToTable: Send
let collector: Server
let answer = { status: 200 }
const received: ExposureEvent[][] = []

beforeAll(async () => {
  page = await guide('send-exposures.md')
  folder = await mkdtemp(join(tmpdir(), 'oc-exposures-'))
  collector = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      received.push(JSON.parse(body) as ExposureEvent[])
      response.writeHead(answer.status).end()
    })
  })
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('EXPOSURES_URL', `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`)
  const load = async <T>(heading: string, name: string): Promise<T> => {
    const path = join(folder, `${name}.ts`)
    await writeFile(path, tsBlocksUnder(page, heading)[0] as string)
    const module = (await import(/* @vite-ignore */ pathToFileURL(path).href)) as Record<string, T>
    return module[name] as T
  }
  exposureSender = await load('The sender', 'exposureSender')
  sendToCollector = await load('To an HTTP address', 'sendToCollector')
  sendToTable = await load('To a table', 'sendToTable')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise((resolve) => collector.close(resolve))
  await rm(folder, { recursive: true, force: true })
})

const event = (n: number, changes: Partial<ExposureEvent> = {}): ExposureEvent => ({
  schemaVersion: 1,
  instance: 'paywall',
  experiment: 'paywall-2026',
  variation: 'slideshow',
  unit: 'user',
  unitId: `user-${n}`,
  revision: 1,
  configVersion: 'c'.repeat(64),
  algorithmVersion: 2,
  timestamp: '2026-01-01T00:00:00.000Z',
  exposureKey: JSON.stringify(['paywall', 'paywall-2026', 'slideshow', `user-${n}`]),
  ...changes,
})
const ids = (batches: readonly (readonly ExposureEvent[])[]): string[] =>
  batches.flat().map(({ unitId }) => unitId)
const users = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, i) => `user-${from + i}`)

describe('the sender on the page', () => {
  let batches: ExposureEvent[][]
  let down: boolean
  const warnings: { waiting: number; dropped: number }[] = []
  const send: Send = async (events) => {
    if (down) throw new Error('down')
    batches.push([...events])
  }
  const make = (options: Partial<Parameters<MakeSender>[0]> = {}): Sender =>
    exposureSender({ send, warn: (_message, fields) => warnings.push(fields), ...options })

  beforeEach(() => {
    batches = []
    down = false
    warnings.length = 0
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends nothing in the request, then everything in batches, in order', async () => {
    const sender = make()
    for (let n = 0; n < 250; n += 1) sender.add(event(n))
    expect(batches).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(ids(batches)).toEqual(users(0, 250))
    expect(warnings).toEqual([])
    await sender.close()
  })

  it('tries a failed batch again: nothing is lost, sent twice or out of order', async () => {
    const sender = make({ size: 10 })
    for (let n = 0; n < 25; n += 1) sender.add(event(n))
    down = true
    await vi.advanceTimersByTimeAsync(4_000)
    expect(warnings).toEqual([
      { waiting: 25, dropped: 0 },
      { waiting: 25, dropped: 0 },
    ])
    sender.add(event(25))
    down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ids(batches)).toEqual(users(0, 26))
    expect(warnings).toHaveLength(2)
    await sender.close()
  })

  it('holds at most `keep` events: the oldest go, and it says how many', async () => {
    const sender = make({ keep: 100 })
    down = true
    for (let n = 0; n < 130; n += 1) sender.add(event(n))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(warnings).toEqual([{ waiting: 100, dropped: 30 }])
    down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ids(batches)).toEqual(users(30, 130))
    // Said once: the next outage starts at 0.
    expect(warnings).toHaveLength(1)
    await sender.close()
  })

  it('makes room too when a batch comes back to a list that filled up meanwhile', async () => {
    let fail = (): void => undefined
    const sender = make({
      keep: 100,
      send: () => new Promise((_, reject) => (fail = () => reject(new Error('down')))),
    })
    for (let n = 0; n < 100; n += 1) sender.add(event(n))
    await vi.advanceTimersByTimeAsync(2_000)
    for (let n = 100; n < 160; n += 1) sender.add(event(n))
    fail()
    await vi.advanceTimersByTimeAsync(0)
    expect(warnings).toEqual([{ waiting: 100, dropped: 60 }])
  })

  it('has one send under way at a time, and close waits for it', async () => {
    const finish: (() => void)[] = []
    const sender = make({
      size: 1,
      send: (events) => {
        batches.push([...events])
        return new Promise((resolve) => finish.push(resolve))
      },
    })
    sender.add(event(0))
    sender.add(event(1))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ids(batches)).toEqual(['user-0'])
    let closed = false
    const closing = sender.close().then(() => (closed = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(closed).toBe(false)
    finish[0]?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(ids(batches)).toEqual(['user-0', 'user-1'])
    finish[1]?.()
    await closing
    expect(vi.getTimerCount()).toBe(0)
  })

  it('close sends what waits, and says what it could not send', async () => {
    const sender = make()
    sender.add(event(0))
    await sender.close()
    expect(ids(batches)).toEqual(['user-0'])
    const late = make()
    late.add(event(1))
    down = true
    await late.close()
    expect(warnings).toEqual([{ waiting: 1, dropped: 0 }])
  })

  it('takes the events of the library itself', async () => {
    vi.useRealTimers()
    const sender = make()
    const { chameleon } = await startHarness((a) => a.put('paywall', doc({ state: 'live' })), {
      onExposure: (exposure: ExposureEvent) => sender.add(exposure),
    })
    const paywall = chameleon.getInstance('paywall', {
      default: { layout: 'classic', trialDays: 7 },
    })
    for (const id of ['a', 'b', 'a']) paywall.getVariation(id)
    await chameleon.close()
    await sender.close()
    expect(ids(batches)).toEqual(['a', 'b', 'a'])
  })
})

describe('the HTTP function on the page', () => {
  beforeEach(() => {
    received.length = 0
    answer = { status: 200 }
  })

  it('posts the batch as JSON', async () => {
    await sendToCollector([event(1), event(2)])
    expect(received).toEqual([[event(1), event(2)]])
  })

  it.each([429, 500, 503])('rejects on %d, so that the batch is tried again', async (status) => {
    answer = { status }
    await expect(sendToCollector([event(1)])).rejects.toThrow(String(status))
  })

  it('gives a refused batch up, saying how many, never whose', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    answer = { status: 400 }
    await sendToCollector([event(1), event(2)])
    expect(error.mock.calls).toEqual([
      ['the collector refused exposures', { status: 400, count: 2 }],
    ])
    error.mockRestore()
  })
})

describe('the table on the page', () => {
  it('keeps the first row of each user in each variation, and the split check counts from it', async () => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const database = new DatabaseSync(':memory:')
    database.exec(firstSql(page))
    vi.stubGlobal('db', {
      query: async (sql: string, values: string[]) => database.prepare(sql).run(...values),
    })
    const arm = (n: number): Partial<ExposureEvent> => ({
      variation: n < 60 ? 'control' : 'slideshow',
    })
    const everybody = Array.from({ length: 100 }, (_, n) => event(n, arm(n)))
    await sendToTable(everybody)
    // The same users again, on a later payload; and a repeat inside one batch.
    await sendToTable(everybody.map((e) => ({ ...e, revision: 2 })))
    await sendToTable([event(100, arm(100)), event(100, arm(100))])
    const rows = database.prepare('SELECT unit_id, revision FROM exposures').all()
    expect(rows).toHaveLength(101)
    expect(rows.every(({ revision }) => revision === 1)).toBe(true)
    // 60 and 41 users where 50.5 each are expected: 2 * 9.5² / 50.5.
    const [check] = database.prepare(firstSql(await guide('trustworthy-results.md'))).all()
    expect(check?.chi_square).toBeCloseTo((2 * 9.5 ** 2) / 50.5, 10)
    database.close()
    vi.unstubAllGlobals()
  })
})
