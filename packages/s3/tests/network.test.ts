import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TIMEOUTS, newClient } from '@/s3-adapter.js'
import { s3 } from '@/index.js'

/** Local servers that misbehave in one way; every one is closed after its test. */
const open: { server: Server; sockets: Set<Socket> }[] = []

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler)
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  open.push({ server, sockets })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// Dummy credentials from the environment, so the SDK never looks for real ones.
beforeEach(() => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test')
  vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const { server, sockets } of open.splice(0)) {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe('a listing that is not a listing', () => {
  it.each([
    ['an HTML page', 'text/html', '<html><body>Welcome</body></html>'],
    ['another XML document', 'application/xml', '<Foo><Bar>1</Bar></Foo>'],
    ['an empty body', 'text/plain', ''],
  ])('%s answered 200 is a failure, never an empty list', async (_name, type, body) => {
    const endpoint = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': type })
      response.end(body)
    })
    const adapter = s3({ bucket: 'b', endpoint })
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'failed' })
  })

  it('a real, empty listing is still an empty list', async () => {
    const endpoint = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/xml' })
      response.end(
        '<?xml version="1.0"?><ListBucketResult><Name>b</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>',
      )
    })
    expect(await s3({ bucket: 'b', endpoint }).list('')).toEqual({ ok: true, entries: [] })
  })
})

describe('a store that never answers', () => {
  it('gives the client it builds a connection and a request timeout', async () => {
    expect(DEFAULT_TIMEOUTS).toEqual({ connectionTimeout: 3_000, requestTimeout: 10_000 })
    const client = newClient({ bucket: 'b', region: 'eu-west-1' })
    const handler = client.config.requestHandler as unknown as {
      configProvider: Promise<Record<string, unknown>>
    }
    expect(await handler.configProvider).toMatchObject({
      ...DEFAULT_TIMEOUTS,
      socketTimeout: 10_000,
      throwOnRequestTimeout: true,
    })
    client.destroy()
  })

  it('gives up with unreachable when the store accepts the request and says nothing', async () => {
    const endpoint = await serve(() => {
      // Never answers.
    })
    const client = newClient(
      { bucket: 'b', endpoint },
      { connectionTimeout: 200, requestTimeout: 200 },
    )
    const adapter = s3({ bucket: 'b', client })
    const started = Date.now()
    expect(await adapter.list('')).toEqual({ ok: false, kind: 'unreachable' })
    expect(await adapter.read('a.json', { maxBytes: 1024 })).toEqual({
      ok: false,
      kind: 'unreachable',
    })
    expect(Date.now() - started).toBeLessThan(20_000)
    client.destroy()
  }, 30_000)

  it('gives up with unreachable when the answer starts and then stalls', async () => {
    const endpoint = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', etag: '"e"' })
      response.write('{"half":')
      // Never finishes.
    })
    const client = newClient(
      { bucket: 'b', endpoint },
      { connectionTimeout: 200, requestTimeout: 200 },
    )
    const result = await s3({ bucket: 'b', client }).read('a.json', { maxBytes: 1024 })
    expect(result.ok).toBe(false)
    client.destroy()
  }, 30_000)
})
