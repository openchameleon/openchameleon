// Runs the adapter conformance suite and the stale-write probe against a real S3-compatible store:
// a throwaway MinIO in Docker. It is not part of `pnpm check` (it needs Docker).
//
//   pull the pinned image -> docker run (random local port, random throwaway credentials) -> create a
//   bucket -> run every check, each on its own prefix -> run the probe -> run the control, the same
//   adapter with its write condition removed, which must fail -> always remove the container
//
// Run it through the root script `pnpm test:s3:minio`, which builds the packages first. Docker must
// already be running; this script never starts it.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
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
const PULL_PAUSE_MS = 10_000

// The checks that can only pass when the store is asked to compare. With the condition removed from
// every write, each must fail; a check that only writes and reads must still pass, which shows the
// control reached the store.
const MUST_FAIL_WITHOUT_CONDITION = [
  'create on an existing key answers conflict and leaves the bytes unchanged',
  'write with a superseded version answers conflict and leaves the bytes unchanged',
  'write with ifMatch to a key that does not exist answers conflict, not notFound',
  'two writes with the same version started together: exactly one succeeds, the other conflicts',
  'two creates of the same missing key started together: exactly one succeeds, the other conflicts',
  'the stale-write probe passes',
]
const MUST_PASS_WITHOUT_CONDITION =
  'create returns a version and read returns the same bytes and version'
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
      await docker('pull', '--quiet', image)
      return true
    } catch (error) {
      const said = String(error.stderr ?? error.message).trim()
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

/** `client` with the condition taken off every write: the adapter as if it never sent one. */
function withoutWriteCondition(client) {
  return {
    send(command) {
      if (command instanceof PutObjectCommand) {
        delete command.input.IfMatch
        delete command.input.IfNoneMatch
      }
      return client.send(command)
    },
  }
}

/** Run every conformance check, each on its own prefix; returns `[{ name, error }]`. */
async function runChecks(client, root) {
  let count = 0
  const factory = () => {
    count += 1
    return { adapter: s3({ bucket, prefix: `${root}-${count}/`, client }) }
  }
  const results = []
  for (const check of conformanceChecks(factory)) {
    const error = await check.run().then(
      () => undefined,
      (thrown) => thrown,
    )
    results.push({ name: check.name, error })
  }
  return results
}

/** Prove that this run can fail: returns the problems, none when the control failed as it must. */
async function runControl(client) {
  console.log('\ncontrol: the same adapter with its write condition removed must fail')
  const results = await runChecks(withoutWriteCondition(client), 'control')
  const byName = new Map(results.map((result) => [result.name, result]))
  const problems = []
  for (const name of MUST_FAIL_WITHOUT_CONDITION) {
    const result = byName.get(name)
    if (result === undefined) problems.push(`there is no check named '${name}'`)
    else if (result.error === undefined) problems.push(`'${name}' passed without the condition`)
    else console.log(`ok    failed, as it must: ${name}`)
  }
  const sound = byName.get(MUST_PASS_WITHOUT_CONDITION)
  if (sound === undefined || sound.error !== undefined) {
    problems.push(
      `'${MUST_PASS_WITHOUT_CONDITION}' did not pass, so the failures above prove nothing: ` +
        (sound?.error?.message ?? 'no such check'),
    )
  }
  return problems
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

  let failures = 0
  const results = await runChecks(client, 'run')
  for (const { name, error } of results) {
    if (error === undefined) console.log(`ok    ${name}`)
    else {
      failures += 1
      console.log(`FAIL  ${name}\n      ${error.message}`)
    }
  }

  const probe = await probeStaleWrite(s3({ bucket, prefix: 'probe/', client }))
  if (probe.ok) {
    console.log('ok    the stale-write probe passes against MinIO')
  } else {
    failures += 1
    console.log(`FAIL  the stale-write probe: ${probe.problem}: ${probe.reason}`)
  }

  const total = results.length + 1
  console.log(`${total - failures} of ${total} checks passed`)

  const problems = await runControl(client)
  for (const problem of problems) console.log(`FAIL  control: ${problem}`)
  failures += problems.length

  console.log(
    failures === 0 ? '\nMinIO: every check passed' : `\nMinIO: ${failures} check(s) failed`,
  )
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
