import { describe, expect, it } from 'vitest'
import { conformanceChecks, probeStaleWrite } from 'openchameleon/testing'
import { s3 } from '@/index.js'
import { FAKE_BUCKET, FAKE_OWNER, fakeS3, type FakeS3Flaws } from './helpers/fake-s3-client.js'

/** A factory that builds a fresh fake and an adapter over it for every check. */
const factoryFor = (prefix: string, flaws?: FakeS3Flaws) => () => ({
  adapter: s3({
    bucket: FAKE_BUCKET,
    prefix,
    expectedBucketOwner: FAKE_OWNER,
    client: fakeS3(flaws).client,
  }),
})

describe('the S3 adapter over the fake client passes the conformance suite', () => {
  for (const prefix of ['docs/', 'docs', 'a/b', '']) {
    describe(`prefix ${JSON.stringify(prefix)}`, () => {
      for (const check of conformanceChecks(factoryFor(prefix))) {
        it(check.name, check.run)
      }
    })
  }
})

describe('the suite is not passing against a fake that accepts everything', () => {
  it('fails the stale-write checks and the probe when the store ignores the conditions', async () => {
    const failed = new Map<string, string>()
    for (const check of conformanceChecks(factoryFor('docs/', { ignoreConditions: true }))) {
      await check.run().catch((error: Error) => failed.set(check.name, error.message))
    }
    expect([...failed.keys()]).toEqual(
      expect.arrayContaining([
        'create on an existing key answers conflict and leaves the bytes unchanged',
        'write with a superseded version answers conflict and leaves the bytes unchanged',
        'write with ifMatch to a key that does not exist answers conflict, not notFound',
        'two writes with the same version started together: exactly one succeeds, the other conflicts',
        'two creates of the same missing key started together: exactly one succeeds, the other conflicts',
        'the stale-write probe passes',
      ]),
    )
  })

  it('makes the probe report staleWriteAccepted and writes only the probe key', async () => {
    const fake = fakeS3({ ignoreConditions: true })
    const adapter = s3({ bucket: FAKE_BUCKET, prefix: 'docs', client: fake.client })
    expect(await probeStaleWrite(adapter)).toMatchObject({
      ok: false,
      problem: 'staleWriteAccepted',
    })
    const keys = fake.calls.filter((call) => call.command === 'PutObject').map((c) => c.input.Key)
    expect(new Set(keys)).toEqual(new Set(['docs/.openchameleon-init']))
  })
})

describe('the probe `init` runs, against the S3 adapter', () => {
  it('passes and leaves the probe object in the prefix', async () => {
    const fake = fakeS3()
    const adapter = s3({ bucket: FAKE_BUCKET, prefix: 'docs', client: fake.client })
    expect(await probeStaleWrite(adapter)).toEqual({ ok: true })
    expect(fake.stored('docs/.openchameleon-init')).toBeDefined()
  })

  it('sends a condition on every write it makes, the probe key included', async () => {
    const fake = fakeS3()
    const adapter = s3({ bucket: FAKE_BUCKET, prefix: 'docs', client: fake.client })
    await probeStaleWrite(adapter)
    const puts = fake.calls.filter((call) => call.command === 'PutObject')
    expect(puts.length).toBeGreaterThanOrEqual(3)
    for (const put of puts) {
      const conditions = [put.input.IfMatch, put.input.IfNoneMatch].filter((v) => v !== undefined)
      expect(conditions).toHaveLength(1)
    }
  })
})
