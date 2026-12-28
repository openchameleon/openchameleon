// Runs the adapter conformance suite and the stale-write probe against a real S3-compatible store:
// a throwaway MinIO in Docker. It is not part of `pnpm check` (it needs Docker).
//
//   pull the pinned image -> docker run (random local port, random throwaway credentials) -> create a
//   bucket -> run every check, each on its own prefix -> run the probe -> always remove the container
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

// MinIO RELEASE.2026-12-21T00-09-29Z, as built by Chainguard: it pulls without a login, which MinIO's
// own image does not. The free tier publishes only `latest`, so this pins the digest `latest` had on
// 2026-12-25. If a pull by it ever fails, pin the current digest of `latest` and run this again.
const PINNED_IMAGE =
  'cgr.dev/chainguard/minio@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7'
const image = process.env.MINIO_IMAGE ?? PINNED_IMAGE

const PULL_TRIES = 3
const PULL_LIMIT_MS = 120_000
const PULL_PAUSE_MS = 10_000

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
  await docker('rm', '-f', '-v', name).catch(() => undefined)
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

/** Make the image local, trying a registry that refuses or throttles a few times. */
async function pullImage() {
  const present = await docker('image', 'inspect', image).then(
    () => true,
    () => false,
  )
  if (present) return true
  for (let attempt = 1; attempt <= PULL_TRIES; attempt += 1) {
    try {
      await run('docker', ['pull', '--quiet', image], { env: process.env, timeout: PULL_LIMIT_MS })
      return true
    } catch (error) {
      const said = String(error.stderr || error.message).trim()
      console.error(`docker pull failed (try ${attempt} of ${PULL_TRIES}): ${said}`)
      if (attempt < PULL_TRIES) await sleep(PULL_PAUSE_MS)
    }
  }
  return false
}

/** The container's last log lines, with the throwaway credentials blanked. */
async function containerLog() {
  const { stdout, stderr } = await docker('logs', '--tail', '20', name).catch(() => ({
    stdout: '',
    stderr: '',
  }))
  return `${stdout}${stderr}`.replaceAll(user, '***').replaceAll(password, '***').trim()
}

async function main() {
  try {
    await docker('info')
  } catch {
    console.error('Docker is not running. Start it yourself and run this again.')
    return 2
  }

  console.log(`image ${image}`)
  if (!(await pullImage())) {
    console.error(`The image could not be pulled after ${PULL_TRIES} tries.`)
    return 1
  }

  process.env.MINIO_ROOT_USER = user
  process.env.MINIO_ROOT_PASSWORD = password
  await docker(
    'run',
    '-d',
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
    console.error(`MinIO did not become ready in 30 seconds.\n${await containerLog()}`)
    return 1
  }

  // Best effort: it only names the release in the log.
  const release = await docker('exec', name, 'minio', '--version').then(
    ({ stdout }) => stdout.trim().split('\n')[0],
    () => 'release unknown',
  )
  console.log(`${release}\n`)

  const client = new S3Client({
    region: 'us-east-1',
    endpoint: `http://127.0.0.1:${port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: user, secretAccessKey: password },
  })
  await client.send(new CreateBucketCommand({ Bucket: bucket }))

  let prefixes = 0
  let failures = 0
  const checks = conformanceChecks(() => {
    prefixes += 1
    return { adapter: s3({ bucket, prefix: `run-${prefixes}/`, client }) }
  })
  for (const check of checks) {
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

  const total = checks.length + 1
  console.log(`${total - failures} of ${total} checks passed`)

  console.log(
    failures === 0 ? '\nMinIO: every check passed' : `\nMinIO: ${failures} check(s) failed`,
  )
  return failures === 0 ? 0 : 1
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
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
