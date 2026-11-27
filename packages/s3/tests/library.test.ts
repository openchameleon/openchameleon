import { describe, expect, it } from 'vitest'
import { OpenChameleon } from 'openchameleon'
import type { Logger } from 'openchameleon'
import { s3 } from '@/index.js'
import { FAKE_BUCKET, fakeS3 } from './helpers/fake-s3-client.js'

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }
const arm = (name: string, data: unknown = { n: 1 }) => ({ name, data: data as never })
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** The adapter exactly as the library's own documentation builds it, over the mocked client. */
function documented() {
  const fake = fakeS3()
  const storage = s3({ bucket: FAKE_BUCKET, prefix: 'prod/', client: fake.client })
  return { fake, storage }
}

describe('the library over s3({ bucket, prefix }): the adapter owns the prefix', () => {
  it('manage writes and reads prod/<name>.json and nothing at the bucket root', async () => {
    const { fake, storage } = documented()
    const handle = await OpenChameleon.manage('paywall', { storage, logger: quiet })
    await handle.createExperiment({ name: 'first' }, arm('control'), [arm('b')], [50, 50])
    expect(fake.stored('prod/paywall.json')).toBeDefined()
    expect(fake.stored('paywall.json')).toBeUndefined()

    const again = await OpenChameleon.manage('paywall', { storage, logger: quiet })
    expect(again.getAllExperiments().map((experiment) => experiment.name)).toEqual(['first'])

    const keys = fake.calls.flatMap((call) =>
      call.command === 'ListObjectsV2' ? [] : [String(call.input.Key)],
    )
    expect(keys.length).toBeGreaterThan(2)
    for (const key of keys) expect(key).toBe('prod/paywall.json')
  })

  it('create lists only under the prefix and loads the instances found there', async () => {
    const { fake, storage } = documented()
    const writer = await OpenChameleon.manage('paywall', { storage, logger: quiet })
    await writer.createExperiment({ name: 'first' }, arm('control'), [arm('b')], [50, 50])
    // Objects that are not this adapter's: a lookalike at the root and one under a sibling prefix.
    fake.seed('stray.json', bytes('not a document'))
    fake.seed('prod-staging/other.json', bytes('not a document'))
    fake.calls.length = 0

    const chameleon = await OpenChameleon.create({ storage, logger: quiet })
    try {
      expect(chameleon.getAllInstances()).toEqual(['paywall'])
    } finally {
      await chameleon.close()
    }
    const lists = fake.calls.filter((call) => call.command === 'ListObjectsV2')
    expect(lists.length).toBeGreaterThan(0)
    for (const call of lists) expect(call.input.Prefix).toBe('prod/')
    for (const call of fake.calls.filter((c) => c.command === 'GetObject')) {
      expect(String(call.input.Key).startsWith('prod/')).toBe(true)
    }
  })

  it('a management write through create lands at prod/<name>.json too', async () => {
    const { fake, storage } = documented()
    const chameleon = await OpenChameleon.create({ storage, logger: quiet })
    try {
      const handle = chameleon.getInstance('checkout', { default: { n: 0 } })
      await handle.createExperiment({ name: 'one' }, arm('control', { n: 0 }), [arm('b')], [50, 50])
    } finally {
      await chameleon.close()
    }
    expect(fake.stored('prod/checkout.json')).toBeDefined()
    expect(fake.stored('checkout.json')).toBeUndefined()
  })
})
