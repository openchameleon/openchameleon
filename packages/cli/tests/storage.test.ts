import { describe, expect, it } from 'vitest'
import { createStorage } from '@/storage.js'
import { FAKE_BUCKET, fakeS3 } from '../../s3/tests/helpers/fake-s3-client.js'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)
const MAX = 1024

describe('the storage of a target is the S3 adapter, which owns the prefix', () => {
  it('reads and lists a document under the prefix by its bare name', async () => {
    const fake = fakeS3()
    fake.seed('app/paywall.json', bytes('{}'))
    fake.seed('app/nested/x.json', bytes('{}'))
    fake.seed('other/paywall2.json', bytes('{}'))
    const storage = createStorage({ bucket: FAKE_BUCKET, prefix: 'app' }, { client: fake.client })
    const read = await storage.read('paywall.json', { maxBytes: MAX })
    expect(read).toMatchObject({ ok: true, status: 'found' })
    const listed = await storage.list('')
    expect(listed).toMatchObject({ ok: true, entries: [{ key: 'paywall.json' }] })
  })

  it('writes under the prefix', async () => {
    const fake = fakeS3()
    const storage = createStorage({ bucket: FAKE_BUCKET, prefix: 'app/' }, { client: fake.client })
    expect((await storage.write('paywall.json', bytes('{}'))).ok).toBe(true)
    expect(fake.stored('app/paywall.json')).toBeDefined()
  })

  it('writes at the bucket root when there is no prefix', async () => {
    const fake = fakeS3()
    const storage = createStorage({ bucket: FAKE_BUCKET, prefix: '' }, { client: fake.client })
    expect((await storage.write('paywall.json', bytes('{}'))).ok).toBe(true)
    expect(fake.stored('paywall.json')).toBeDefined()
  })

  it('passes a failed listing through', async () => {
    const fake = fakeS3()
    const storage = createStorage({ bucket: 'no-such', prefix: 'app' }, { client: fake.client })
    expect(await storage.list('')).toEqual({ ok: false, kind: 'unreachable' })
  })

  it('keeps the adapter capabilities', () => {
    const fake = fakeS3()
    const storage = createStorage({ bucket: FAKE_BUCKET, prefix: 'app' }, { client: fake.client })
    expect(storage.capabilities).toEqual({ conditionalWrites: true })
  })
})
