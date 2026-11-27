import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A local HTTP server that answers the S3 calls the commands make (list, get and conditional put), path-style. */
export interface FakeS3Server {
  /** `http://127.0.0.1:<port>` */
  readonly url: string
  /** The keys written by a PUT, in order. */
  readonly puts: string[]
  /** What a key holds now, or undefined. */
  stored(key: string): string | undefined
  close(): Promise<void>
}

const BUCKET = 'the-bucket'
const xml = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?>${body}`
const errorBody = (code: string): string =>
  xml(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`)

/**
 * Serves `documents` (key to JSON text) from `the-bucket`. A request for any other bucket is
 * answered `AccessDenied` (403), so a test can prove a refusal reaches the exit code; a missing key
 * is `NoSuchKey` (404).
 */
export async function fakeS3Server(
  seed: Record<string, string>,
  options: { readonly ignoreConditions?: boolean } = {},
): Promise<FakeS3Server> {
  const documents: Record<string, string> = { ...seed }
  const puts: string[] = []
  const etagOf = (text: string): string => `"${createHash('md5').update(text).digest('hex')}"`
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const [, bucket = '', ...rest] = url.pathname.split('/')
    const key = decodeURIComponent(rest.join('/'))
    const send = (status: number, body: string, headers: Record<string, string> = {}): void => {
      response.writeHead(status, { 'content-type': 'application/xml', ...headers })
      response.end(body)
    }
    if (bucket !== BUCKET) return send(403, errorBody('AccessDenied'))
    if (key === '' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? ''
      const contents = Object.keys(documents)
        .filter((name) => name.startsWith(prefix))
        .map(
          (name) =>
            `<Contents><Key>${name}</Key><ETag>${etagOf(documents[name] as string)}</ETag></Contents>`,
        )
      return send(
        200,
        xml(
          `<ListBucketResult><Name>${BUCKET}</Name><IsTruncated>false</IsTruncated>${contents.join('')}</ListBucketResult>`,
        ),
      )
    }
    if (request.method === 'PUT') {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const current = documents[key]
        const ifMatch = request.headers['if-match']
        const ifNoneMatch = request.headers['if-none-match']
        if (options.ignoreConditions !== true) {
          if (ifNoneMatch === '*' && current !== undefined) {
            return send(412, errorBody('PreconditionFailed'))
          }
          if (ifMatch !== undefined && (current === undefined || etagOf(current) !== ifMatch)) {
            return send(current === undefined ? 404 : 412, errorBody('PreconditionFailed'))
          }
        }
        const body = Buffer.concat(chunks).toString('utf8')
        documents[key] = body
        puts.push(key)
        send(200, '', { etag: etagOf(body) })
      })
      return
    }
    const document = documents[key]
    if (document === undefined) return send(404, errorBody('NoSuchKey'))
    send(200, document, { 'content-type': 'application/json', etag: etagOf(document) })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    puts,
    stored: (key) => documents[key],
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
