/** The guide's ways to start a web server, with real requests: what a request gets while the store loads. */
import { createServer, get } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenChameleon, type Chameleon, type ExposureEvent } from '@/index.js'
import { arm, controlledAdapter, doc } from '../helpers/runtime-kit.js'

const DEFAULT = { layout: 'default' }
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const cleanUp: (() => unknown)[] = []
afterEach(async () => {
  for (const undo of cleanUp.splice(0).reverse()) await undo()
  vi.clearAllMocks()
})

/** A store with one live experiment, both arms the same, that answers its listing only after `answer()`. */
async function slowStore() {
  const store = controlledAdapter()
  const same = { layout: 'experiment' }
  await store.put(
    'paywall',
    doc({ state: 'live', control: arm('control', same), variations: [arm('slideshow', same)] }),
  )
  let answer = (): void => {}
  const answered = new Promise<void>((resolve) => (answer = resolve))
  const list = store.list.bind(store)
  const storage = Object.assign(store, {
    list: async (...args: Parameters<typeof list>) => {
      await answered
      return list(...args)
    },
  })
  return { storage, answer: () => answer() }
}

/** Open a port that answers with the layout the user is served, and with a health check. */
async function openPort(chameleon: Chameleon): Promise<string> {
  const paywall = chameleon.getInstance('paywall', { default: DEFAULT })
  const server = createServer((request, response) => {
    if (request.url !== '/health') response.end(paywall.getVariation('alice').data.layout)
    else response.writeHead(chameleon.status().ready ? 200 : 503).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanUp.push(
    () => chameleon.close(),
    () => new Promise((resolve) => server.close(resolve)),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const ask = (url: string): Promise<{ status: number | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    get(url, { agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (part: string) => (body += part))
      response.on('end', () => resolve({ status: response.statusCode, body }))
    }).on('error', reject)
  })

describe('a web server while the store loads', () => {
  it('create, then listen: the port opens only when the experiments are there', async () => {
    const { storage, answer } = await slowStore()
    const opened = vi.fn()
    const starting = OpenChameleon.create({ storage, logger: quiet, onExposure: () => {} })
      .then(openPort)
      .then((url) => {
        opened()
        return url
      })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(opened).not.toHaveBeenCalled()
    answer()
    const url = await starting
    const answers = await Promise.all(Array.from({ length: 20 }, () => ask(url)))
    expect(answers.every(({ body }) => body === 'experiment')).toBe(true)
  })

  it('in the background, the port open early: the health check holds users back until ready', async () => {
    const { storage, answer } = await slowStore()
    const chameleon = OpenChameleon.createInBackground({
      storage,
      logger: quiet,
      onExposure: () => {},
    })
    const url = await openPort(chameleon)
    expect((await ask(`${url}/health`)).status).toBe(503)
    answer()
    await chameleon.waitUntilReady()
    expect((await ask(`${url}/health`)).status).toBe(200)
    expect((await ask(url)).body).toBe('experiment')
  })

  it('in the background, waitUntilReady before listen: no request gets the default', async () => {
    const { storage, answer } = await slowStore()
    const chameleon = OpenChameleon.createInBackground({
      storage,
      logger: quiet,
      onExposure: () => {},
    })
    const paywall = chameleon.getInstance('paywall', { default: DEFAULT }) // at the top of a file
    setTimeout(answer, 5)
    await chameleon.waitUntilReady({ timeoutMs: 10_000 })
    expect((await ask(await openPort(chameleon))).body).toBe('experiment')
    expect(paywall.getVariation('alice').data).toEqual({ layout: 'experiment' })
  })

  it('in the background, not waiting: an early request gets the default, unrecorded, and the log says so', async () => {
    const { storage, answer } = await slowStore()
    const exposures: ExposureEvent[] = []
    const chameleon = OpenChameleon.createInBackground({
      storage,
      logger: quiet,
      onExposure: (event) => exposures.push(event),
    })
    const url = await openPort(chameleon)
    expect((await ask(url)).body).toBe('default')
    expect((await ask(url)).body).toBe('default')
    expect(exposures).toEqual([])
    const early = quiet.warn.mock.calls.filter(([, fields]) => fields.code === 'NOT_READY')
    expect(early).toHaveLength(1)
    answer()
    await chameleon.waitUntilReady()
    expect((await ask(url)).body).toBe('experiment')
    expect(exposures).toHaveLength(1)
  })
})
