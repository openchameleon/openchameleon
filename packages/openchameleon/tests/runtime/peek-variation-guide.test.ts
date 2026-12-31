import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ExposureEvent, Instance } from '@/runtime/types.js'
import { tsBlocksUnder } from '../helpers/ts-blocks.js'
import { arm, doc, startHarness } from '../helpers/runtime-kit.js'

// The examples under "Look now, record later" in guide/usage.md are what teams copy, so this test
// takes them from the page and runs them. Their types are erased here; `pnpm check:examples` checks those.

interface Email {
  readonly to: string
  readonly subject: string
  readonly exposure: ExposureEvent | null
}
type HelpText = (menu: Instance<{ place: string }>, userId: string) => string
type BuyButton = (
  page: Instance<{ label: string }>,
  userId: string,
  product: { inStock: boolean },
) => string | null
type QueueEmail = (
  campaign: Instance<{ subject: string }>,
  user: { id: string; email: string },
  queue: { add(email: Email): Promise<void> },
) => Promise<void>
type Handle = (event: ExposureEvent) => Promise<void>
type ExposureHandler = (
  staff: ReadonlySet<string>,
  analytics: { send(event: ExposureEvent): Promise<void> },
) => Handle
type SendQueuedEmail = (
  email: Email,
  mailer: { send(to: string, subject: string): Promise<void> },
  handle: Handle,
) => Promise<void>
type PayButton = (
  page: Instance<{ oneClick: boolean }>,
  user: { id: string; hasSavedCard: boolean },
) => string

let folder: string
let helpText: HelpText
let buyButton: BuyButton
let queueEmail: QueueEmail
let exposureHandler: ExposureHandler
let sendQueuedEmail: SendQueuedEmail
let payButton: PayButton

beforeAll(async () => {
  const page = await readFile(
    fileURLToPath(new URL('../../../../guide/usage.md', import.meta.url)),
    'utf8',
  )
  folder = await mkdtemp(join(tmpdir(), 'oc-peek-'))
  const load = async (file: string, heading: string): Promise<Record<string, unknown>> => {
    const path = join(folder, `${file}.ts`)
    await writeFile(path, tsBlocksUnder(page, heading)[0] as string)
    return (await import(/* @vite-ignore */ pathToFileURL(path).href)) as Record<string, unknown>
  }
  helpText = (await load('help', 'Look only'))['helpText'] as HelpText
  buyButton = (await load('button', 'Record when it is shown'))['buyButton'] as BuyButton
  const email = await load('email', 'Send it from another server')
  queueEmail = email['queueEmail'] as QueueEmail
  exposureHandler = email['exposureHandler'] as ExposureHandler
  sendQueuedEmail = email['sendQueuedEmail'] as SendQueuedEmail
  payButton = (await load('pay', 'A check that only one arm needs'))['payButton'] as PayButton
})

afterAll(async () => {
  await rm(folder, { recursive: true, force: true })
})

async function start<T extends Record<string, string | boolean>>(data: T) {
  const events: ExposureEvent[] = []
  const h = await startHarness(
    (a) =>
      a.put(
        'paywall',
        doc({ state: 'live', control: arm('control', data), variations: [arm('b', data)] }),
      ),
    { onExposure: (event: ExposureEvent) => void events.push(event) },
  )
  return { events, instance: h.runtime.getInstance('paywall', { default: data }) }
}

describe('the examples of "Look now, record later"', () => {
  it('look only: answers from the arm and records nothing', async () => {
    const { events, instance } = await start({ place: 'menu' })
    expect(helpText(instance, 'user-1')).toBe('You find Export in the menu.')
    expect(events).toEqual([])
  })

  it('record when shown: a visit counts only when there is a button', async () => {
    const { events, instance } = await start({ label: 'Buy' })
    expect(buyButton(instance, 'user-1', { inStock: false })).toBeNull()
    expect(events).toEqual([])
    expect(buyButton(instance, 'user-1', { inStock: true })).toBe('Buy')
    expect(events.map((event) => event.unitId)).toEqual(['user-1'])
  })

  it('a check for one arm: the right example leaves the visit out whatever the arm', async () => {
    for (const oneClick of [true, false]) {
      const { events, instance } = await start({ oneClick })
      expect(payButton(instance, { id: 'user-1', hasSavedCard: false })).toBe('Checkout')
      expect(events).toEqual([])
      payButton(instance, { id: 'user-1', hasSavedCard: true })
      expect(events).toHaveLength(1)
    }
  })

  const send = async (staff: ReadonlySet<string>, mail: () => Promise<void>) => {
    const { events, instance } = await start({ subject: 'Hello' })
    const queued: string[] = []
    await queueEmail(
      instance,
      { id: 'user-1', email: 'a@example.com' },
      { add: async (email) => void queued.push(JSON.stringify(email)) },
    )
    const email = JSON.parse(queued[0] as string) as Email
    const sent: ExposureEvent[] = []
    const handle = exposureHandler(staff, { send: async (event) => void sent.push(event) })
    const done = sendQueuedEmail(email, { send: mail }, handle)
    return { done, sent, email, events }
  }

  it('another server: the queued event is sent once the mail goes, stamped then', async () => {
    const later = new Date('2030-05-05T05:05:05.005Z')
    vi.useFakeTimers({ toFake: ['Date'], now: later })
    const { done, sent, email, events } = await send(new Set(), async () => undefined)
    await done
    vi.useRealTimers()
    expect(events).toEqual([])
    expect(sent).toEqual([{ ...email.exposure, timestamp: later.toISOString() }])
    expect(email.exposure?.timestamp).not.toBe(later.toISOString())
  })

  it('another server: the filters of the shared function apply to a queued event', async () => {
    const { done, sent } = await send(new Set(['user-1']), async () => undefined)
    await done
    expect(sent).toEqual([])
  })

  it('another server: a mail that does not go records nothing', async () => {
    const { done, sent } = await send(new Set(), () => Promise.reject(new Error('refused')))
    await expect(done).rejects.toThrow('refused')
    expect(sent).toEqual([])
  })

  it('another server: an email without an exposure sends nothing', async () => {
    const sent: ExposureEvent[] = []
    await sendQueuedEmail(
      { to: 'a', subject: 's', exposure: null },
      { send: async () => undefined },
      async (event) => void sent.push(event),
    )
    expect(sent).toEqual([])
  })
})
