// Throwaway: the one-day move against a real S3-compatible server. See README.md.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import {
  CreateBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { OpenChameleon } from 'openchameleon'
import { s3 } from '@openchameleon/s3'

const run = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, '../../../cli/dist/bin.js')
const IMAGE =
  'cgr.dev/chainguard/minio@sha256:c993248207127cc1e7d551822093bfc1c23b11b23fa27dea9b97544de95571b7'
const name = `spike-${randomBytes(4).toString('hex')}`
const user = `u${randomBytes(6).toString('hex')}`
const password = randomBytes(16).toString('hex')
const OLD = 'old-experiments'
const NEW = 'new-experiments'
const PREFIX = 'live-2026-01-15/'
const problems = []
const want = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`)
  if (!ok) problems.push(what)
}
async function main() {
  await run('docker', ['pull', '--quiet', IMAGE])
  const env = { ...process.env, MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password }
  const flags = ['-e', 'MINIO_ROOT_USER', '-e', 'MINIO_ROOT_PASSWORD', '-p', '127.0.0.1::9000']
  await run('docker', ['run', '-d', '--name', name, ...flags, IMAGE, 'server', '/data'], { env })
  const { stdout } = await run('docker', ['port', name, '9000/tcp'])
  const endpoint = `http://localhost:${stdout.trim().split('\n')[0].split(':').pop()}`
  for (let i = 0; i < 60; i += 1) {
    if (
      await fetch(`${endpoint}/minio/health/live`)
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await sleep(500)
  }
  const client = new S3Client({
    region: 'us-east-1',
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: user, secretAccessKey: password },
  })
  for (const Bucket of [OLD, NEW]) await client.send(new CreateBucketCommand({ Bucket }))
  const store = JSON.parse(readFileSync(join(HERE, 'old-store.json'), 'utf8'))
  for (const [Key, value] of Object.entries(store))
    await client.send(new PutObjectCommand({ Bucket: OLD, Key, Body: JSON.stringify(value) }))
  const listed = async (Bucket) => {
    const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket }))
    return Contents.map(({ Key, ETag, LastModified }) => [Key, ETag, Number(LastModified)])
  }
  const before = await listed(OLD)

  const cliEnv = {
    PATH: process.env.PATH,
    AWS_ACCESS_KEY_ID: user,
    AWS_SECRET_ACCESS_KEY: password,
    AWS_REGION: 'us-east-1',
  }
  const cli = async (...args) => {
    const target = ['--bucket', NEW, '--endpoint', endpoint, '--prefix', PREFIX]
    const all = [BIN, ...args, ...target]
    const out = await run(process.execPath, all, { cwd: HERE, env: cliEnv }).then(
      ({ stdout, stderr }) => ({ code: 0, text: stdout + stderr }),
      (error) => ({ code: error.code, text: `${error.stdout}${error.stderr}` }),
    )
    console.log(
      `\n$ openchameleon ${args.join(' ').replaceAll(endpoint, '<server>')}  [exit ${out.code}]`,
    )
    console.log(
      out.text.trimEnd().split('\n').slice(-14).join('\n').replaceAll(endpoint, '<server>'),
    )
    return out
  }
  const from = ['--from-bucket', OLD, '--from-endpoint', endpoint, '--from-region', 'us-east-1']
  const importing = ['import', ...from, '--defaults', 'defaults.json', '--check-ids', 'ids.txt']

  want((await cli('init')).code === 0, 'init: the server honours conditional writes')
  want((await cli(...importing)).code === 0, 'the dry run exits 0')
  want((await listed(NEW)).length === 1, 'the dry run wrote nothing')
  want((await cli(...importing, '--map', 'migration', '--apply')).code === 0, 'the import exits 0')
  want((await cli('list')).code === 0, 'list exits 0')
  const again = await cli(...importing)
  want(
    again.code === 0 && again.text.includes('to be written: 0 experiments in 0 instances'),
    'the first import again: exit 0, nothing to write',
  )

  const map = JSON.parse(readFileSync(join(HERE, 'migration.json'), 'utf8'))
  const arms = new Map(
    map.instances.flatMap((i) =>
      i.experiments.flatMap((e) =>
        e.arms.map((a) => [JSON.stringify([i.newName, e.newName, a.newName]), a.oldName]),
      ),
    ),
  )
  const defaults = JSON.parse(readFileSync(join(HERE, 'defaults.json'), 'utf8'))
  let exposures = 0
  const started = Date.now()
  const chameleon = await OpenChameleon.create({
    storage: s3({ bucket: NEW, prefix: PREFIX, client }),
    onExposure: () => (exposures += 1),
    refreshIntervalMs: 1000,
  })
  console.log(`\ncreate() read the bucket in ${Date.now() - started} ms`)
  for (const instance of ['paywall', 'onboarding']) {
    const handle = chameleon.getInstance(instance, { default: defaults[instance] })
    const lines = readFileSync(join(HERE, `answers-${instance}.jsonl`), 'utf8')
      .trim()
      .split('\n')
    let arm = 0
    const payload = {}
    for (const line of lines) {
      const old = JSON.parse(line)
      const v = handle.getVariation(old.id, { locale: old.locale ?? null })
      if (arms.get(JSON.stringify([instance, v.experiment, v.variation])) !== old.variation_name)
        arm += 1
      else if (!isDeepStrictEqual(globalThis.structuredClone(v.data), old.data))
        payload[old.locale] = (payload[old.locale] ?? 0) + 1
    }
    want(arm === 0, `${instance}: ${lines.length} saved answers, ${arm} in another arm`)
    const odd = Object.keys(payload).filter((locale) => locale !== 'es-MX')
    want(
      odd.length === 0,
      `${instance}: payloads that differ, by locale ${JSON.stringify(payload)}`,
    )
  }
  want(exposures === 4000, `${exposures} exposures for 4000 answers`)

  const live = () => chameleon.getInstance('paywall', { default: defaults.paywall })
  const experiment = live().getActiveExperiment().name
  await cli('deactivate', 'paywall', experiment, '--yes', '--operator', 'rehearsal')
  const changed = Date.now()
  while (live().getActiveExperiment() !== null && Date.now() - changed < 10_000) await sleep(20)
  want(
    live().getActiveExperiment() === null,
    `a change reached the running library in ${Date.now() - changed} ms (interval 1000)`,
  )
  await chameleon.close()

  want(
    isDeepStrictEqual(await listed(OLD), before),
    `the old bucket is untouched: ${before.length} objects`,
  )
}

try {
  await main()
} catch (error) {
  problems.push(String(error.message).replaceAll(password, '***').slice(0, 400))
} finally {
  await run('docker', ['rm', '-f', '-v', name]).catch(() => undefined)
}
console.log(`\nREHEARSAL: ${problems.length === 0 ? 'PASS' : `FAIL\n- ${problems.join('\n- ')}`}`)
