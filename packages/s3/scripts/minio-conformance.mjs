// Runs the adapter conformance suite and the stale-write probe against a real S3-compatible store:
// a throwaway MinIO in Docker. It is not part of `pnpm check` (it needs Docker).
//
//   docker run (random local port, random throwaway credentials) -> create a bucket -> run every
//   check, each on its own prefix -> run the probe -> always remove the container
//
// Run it through the root script `pnpm test:s3:minio`, which builds the packages first. Docker must
// already be running; this script never starts it.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { conformanceChecks, probeStaleWrite } from 'openchameleon/testing'
import { s3 } from '@openchameleon/s3'

const run = promisify(execFile)
const docker = (...args) => run('docker', args, { env: process.env })

const image = process.env.MINIO_IMAGE ?? 'minio/minio'
const name = `openchameleon-s3-minio-${randomBytes(4).toString('hex')}`
const bucket = 'openchameleon-test'
// Throwaway credentials for this container only; they are passed to Docker by name through the
// environment, never on a command line, and printed nowhere.
const user = `u${randomBytes(6).toString('hex')}`
const password = randomBytes(16).toString('hex')

let removed = false
async function removeContainer() {
  if (removed) return
  removed = true
  await docker('rm', '-f', name).catch(() => undefined)
}

function isLive(port) {
  return new Promise((resolve) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/minio/health/live', timeout: 1000 },
      (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      },
    )
    req.on('error', () => resolve(false))
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.end()
  })
}

async function main() {
  try {
    await docker('info')
  } catch {
    console.error('Docker is not running. Start it yourself and run this again.')
    return 2
  }

  process.env.MINIO_ROOT_USER = user
  process.env.MINIO_ROOT_PASSWORD = password
  await docker(
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-p',
    '127.0.0.1::9000',
    '-e',
    'MINIO_ROOT_USER',
    '-e',
    'MINIO_ROOT_PASSWORD',
    image,
    'server',
    '/data',
  )
  const { stdout } = await docker('port', name, '9000/tcp')
  const port = Number(stdout.trim().split('\n')[0].split(':').pop())

  let live = false
  for (let attempt = 0; attempt < 60 && !live; attempt += 1) {
    live = await isLive(port)
    if (!live) await sleep(500)
  }
  if (!live) {
    console.error('MinIO did not become ready in 30 seconds.')
    return 1
  }

  const client = new S3Client({
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: user, secretAccessKey: password },
  })
  await client.send(new CreateBucketCommand({ Bucket: bucket }))

  let failures = 0
  let count = 0
  const factory = () => {
    count += 1
    return { adapter: s3({ bucket, prefix: `run-${count}/`, client }) }
  }
  for (const check of conformanceChecks(factory)) {
    try {
      await check.run()
      console.log(`ok    ${check.name}`)
    } catch (error) {
      failures += 1
      console.log(`FAIL  ${check.name}\n      ${error.message}`)
    }
  }

  const probe = await probeStaleWrite(s3({ bucket, prefix: 'probe/', client }))
  if (probe.ok) {
    console.log('ok    the stale-write probe passes against MinIO')
  } else {
    failures += 1
    console.log(`FAIL  the stale-write probe: ${probe.problem}: ${probe.reason}`)
  }

  console.log(failures === 0 ? 'MinIO: every check passed' : `MinIO: ${failures} check(s) failed`)
  return failures === 0 ? 0 : 1
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer().finally(() => process.exit(130))
  })
}

let code = 1
try {
  code = await main()
} catch (error) {
  console.error(`test:s3:minio failed: ${error.message}`)
} finally {
  await removeContainer()
}
process.exit(code)
