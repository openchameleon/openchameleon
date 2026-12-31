import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ExposureEvent, Instance } from '@/runtime/types.js'
import { tsBlocksUnder } from '../helpers/ts-blocks.js'
import { arm, doc, startHarness } from '../helpers/runtime-kit.js'

// The three examples under "Look now, record later" in guide/usage.md are what teams copy, so this test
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
type EmailDelivered = (
  email: Email,
  shownAt: Date,
  analytics: { send(event: ExposureEvent): Promise<void> },
) => Promise<void>

let folder: string
let helpText: HelpText
let buyButton: BuyButton
let queueEmail: QueueEmail
let emailDelivered: EmailDelivered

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
  emailDelivered = email['emailDelivered'] as EmailDelivered
})

afterAll(async () => {
  await rm(folder, { recursive: true, force: true })
})

async function start<T extends Record<string, string>>(data: T) {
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

  it('another server: the queued event is sent once delivered, with the time it was shown', async () => {
    const { events, instance } = await start({ subject: 'Hello' })
    const queued: string[] = []
    await queueEmail(
      instance,
      { id: 'user-1', email: 'a@example.com' },
      { add: async (email) => void queued.push(JSON.stringify(email)) },
    )
    const email = JSON.parse(queued[0] as string) as Email
    const sent: ExposureEvent[] = []
    const shownAt = new Date('2026-05-05T05:05:05.005Z')
    await emailDelivered(email, shownAt, { send: async (event) => void sent.push(event) })
    expect(events).toEqual([])
    expect(sent).toEqual([{ ...email.exposure, timestamp: shownAt.toISOString() }])
    expect(email.subject).toBe('Hello')
  })

  it('another server: an email without an exposure sends nothing', async () => {
    const sent: ExposureEvent[] = []
    await emailDelivered({ to: 'a', subject: 's', exposure: null }, new Date(), {
      send: async (event) => void sent.push(event),
    })
    expect(sent).toEqual([])
  })
})
