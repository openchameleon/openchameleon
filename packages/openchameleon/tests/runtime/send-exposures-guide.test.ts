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
  warn?: (message: string, fields: Warning) => void
}) => Sender

let folder: string
let page: string
let exposureSender: MakeSender
let sendToCollector: Send
let sendToTable: Send
let collector: Server
let answer: { status: number; headers?: Record<string, string> } = { status: 200 }
const received: ExposureEvent[][] = []

beforeAll(async () => {
  page = await guide('send-exposures.md')
  folder = await mkdtemp(join(tmpdir(), 'oc-exposures-'))
  collector = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      received.push(JSON.parse(body) as ExposureEvent[])
      response.writeHead(answer.status, answer.headers).end()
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

interface Warning {
  waiting: number
  dropped: number
  reason?: string
}
const MINUTE = 60_000

describe('the sender on the page', () => {
  let batches: ExposureEvent[][]
  let down: boolean
  const warnings: Warning[] = []
  const send: Send = async (events) => {
    if (down) throw Object.assign(new Error('user-1 is in this message'), { code: 'HTTP 503' })
    batches.push([...events])
  }
  const make = (options: Partial<Parameters<MakeSender>[0]> = {}): Sender =>
    exposureSender({ send, warn: (_message, fields) => warnings.push(fields), ...options })
  const fill = (sender: Sender, from: number, to: number): void => {
    for (let n = from; n < to; n += 1) sender.add(event(n))
  }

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
    fill(sender, 0, 250)
    expect(batches).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 50])
    expect(ids(batches)).toEqual(users(0, 250))
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(warnings).toEqual([])
    await sender.close()
  })

  it('tries a failed batch again: nothing is lost, sent twice or out of order', async () => {
    const sender = make({ size: 10 })
    fill(sender, 0, 25)
    down = true
    await vi.advanceTimersByTimeAsync(4_000)
    fill(sender, 25, 26)
    down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ids(batches)).toEqual(users(0, 26))
    await sender.close()
  })

  it('says once a minute that the other side is down, why, and never whose events wait', async () => {
    const sender = make()
    fill(sender, 0, 25)
    down = true
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    const line = { waiting: 25, dropped: 0, reason: 'HTTP 503' }
    expect(warnings).toEqual([line, line])
    down = false
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(warnings).toHaveLength(2)
    await sender.close()
  })

  it('asks a side that is down once every two seconds, however much waits', async () => {
    let tries = 0
    const sender = make({
      send: async () => {
        tries += 1
        throw new Error('down')
      },
    })
    fill(sender, 0, 1_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(tries).toBe(5)
  })

  it.each([
    ['its name', new TypeError('secret'), 'TypeError'],
    [
      'a timeout, whose code is a number',
      new DOMException('secret', 'TimeoutError'),
      'TimeoutError',
    ],
    [
      'the cause that fetch gives',
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      'ECONNREFUSED',
    ],
    ['nothing at all', undefined, 'undefined'],
  ])('says why without the message: %s', async (_, error, reason) => {
    const sender = make({ send: () => Promise.reject(error) })
    fill(sender, 0, 1)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(warnings).toEqual([{ waiting: 1, dropped: 0, reason }])
  })

  it('holds at most `keep` events: the oldest go, and every one that went is counted', async () => {
    const sender = make({ keep: 100 })
    down = true
    fill(sender, 0, 130)
    await vi.advanceTimersByTimeAsync(MINUTE)
    const [line] = warnings as [Warning]
    expect(line.waiting).toBeLessThanOrEqual(100)
    expect(line.waiting + line.dropped).toBe(130)
    down = false
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    // The newest, in order; and the loss is said once.
    expect(ids(batches)).toEqual(users(line.dropped, 130))
    expect(warnings).toHaveLength(1)
    await sender.close()
  })

  it('makes room too when a batch comes back to a list that filled up meanwhile', async () => {
    let fail = (): void => undefined
    const sender = make({
      keep: 100,
      send: () => new Promise((_, reject) => (fail = () => reject(new Error('down')))),
    })
    fill(sender, 0, 100)
    await vi.advanceTimersByTimeAsync(2_000)
    fill(sender, 100, 160)
    fail()
    await vi.advanceTimersByTimeAsync(MINUTE - 2_000)
    const [line] = warnings as [Warning]
    expect(line.waiting).toBeLessThanOrEqual(100)
    // At this moment the batch of the last try is out of the list.
    expect(line.waiting + line.dropped).toBeGreaterThanOrEqual(60)
    expect(line.dropped).toBeGreaterThanOrEqual(60)
  })

  it('says what it drops while a send hangs, and while events come faster than they go', async () => {
    const hanging = make({ keep: 10, send: () => new Promise(() => undefined) })
    fill(hanging, 0, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    fill(hanging, 1, 51)
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ dropped: 40, waiting: 10 })

    warnings.length = 0
    let sent = 0
    const slow = make({
      keep: 50,
      size: 10,
      everyMs: 1_000,
      send: async (events) => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        sent += events.length
      },
    })
    let added = 0
    const traffic = setInterval(() => {
      fill(slow, added, added + 20)
      added += 20
    }, 50)
    await vi.advanceTimersByTimeAsync(MINUTE)
    clearInterval(traffic)
    expect(warnings).toHaveLength(1)
    const closing = slow.close()
    await vi.advanceTimersByTimeAsync(5_000)
    await closing
    const lost = warnings.reduce((sum, { dropped }) => sum + dropped, 0)
    expect(sent + lost).toBe(added)
  })

  it('sends batches, not one event a time, under steady traffic', async () => {
    const sizes: number[] = []
    const sender = make({
      send: async (events) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        sizes.push(events.length)
      },
    })
    let n = 0
    const traffic = setInterval(() => sender.add(event(n++)), 10)
    await vi.advanceTimersByTimeAsync(10_000)
    clearInterval(traffic)
    // About 200 events every two seconds.
    expect(sizes.length).toBeLessThanOrEqual(12)
    const closing = sender.close()
    await vi.advanceTimersByTimeAsync(1_000)
    await closing
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(n)
  })

  it('has one send under way at a time; close waits for it and sends what came meanwhile', async () => {
    const finish: (() => void)[] = []
    const sender = make({
      send: (events) => {
        batches.push([...events])
        return new Promise((resolve) => finish.push(resolve))
      },
    })
    fill(sender, 0, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    fill(sender, 1, 2)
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
    expect(warnings).toEqual([])
  })

  it('close tries once more, and says what it could not send and what comes too late', async () => {
    const sender = make()
    fill(sender, 0, 1)
    down = true
    await sender.close()
    expect(warnings).toEqual([{ waiting: 1, dropped: 0, reason: 'HTTP 503' }])
    fill(sender, 1, 2)
    expect(warnings[1]).toMatchObject({ dropped: 1 })
  })

  it('goes on when `warn` throws', async () => {
    const sender = make({
      warn: () => {
        throw new Error('the logger broke')
      },
    })
    fill(sender, 0, 1)
    down = true
    await vi.advanceTimersByTimeAsync(MINUTE)
    down = false
    await sender.close()
    expect(ids(batches)).toEqual(['user-0'])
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

  it.each([401, 403, 404, 408, 425, 429, 500, 503])(
    'rejects on %d, so that the batch is tried again',
    async (status) => {
      answer = { status }
      await expect(sendToCollector([event(1)])).rejects.toMatchObject({ code: `HTTP ${status}` })
    },
  )

  it.each([301, 302, 303, 307, 308])(
    'rejects on a redirect (%d), which would drop the events',
    async (status) => {
      answer = { status, headers: { location: '/elsewhere' } }
      await expect(sendToCollector([event(1)])).rejects.toThrow()
    },
  )

  it.each([400, 413, 422])(
    'gives a refused batch (%d) up, saying how many, never whose',
    async (status) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      answer = { status }
      await sendToCollector([event(1), event(2)])
      expect(error.mock.calls).toEqual([['the collector refused exposures', { status, count: 2 }]])
      error.mockRestore()
    },
  )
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
    // An id no database text can hold costs its own event, not the batch.
    await sendToTable([event(0, { unitId: 'a\0b' })])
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
