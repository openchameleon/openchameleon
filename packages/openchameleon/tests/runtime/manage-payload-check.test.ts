import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenChameleon } from '@/api/open-chameleon.js'
import type { ManagementHandle, PayloadCheckOptions } from '@/runtime/types.js'
import { control, DEFAULT, slideshow, stored, storedText } from '../helpers/management-kit.js'
import { startHarness } from '../helpers/runtime-kit.js'
import type { Harness } from '../helpers/runtime-kit.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Payload = typeof DEFAULT

/** The two handles that serve nothing, each given what to check with. */
const KINDS = [
  {
    label: 'chameleon.manage(name, checks)',
    make: (h: Harness, checks: PayloadCheckOptions<Payload>) =>
      Promise.resolve().then(() => h.runtime.manage('paywall', checks)),
  },
  {
    label: 'the static manage(name, { storage, ...checks })',
    make: (h: Harness, checks: PayloadCheckOptions<Payload>) =>
      OpenChameleon.manage('paywall', { storage: h.adapter, ...checks }),
  },
] as const

const misshapen = { name: 'slideshow', data: { layout: 'slideshow' } as unknown as Payload }

const create = (admin: ManagementHandle<Payload>, arm = slideshow) =>
  admin.createExperiment({ name: 'paywall-2026' }, control, [arm], [50, 50])

const isShort = (payload: unknown): payload is Payload => (payload as Payload).trialDays <= 7

describe.each(KINDS)('a payload check on $label', ({ make }) => {
  it('refuses a payload that does not have the default shape, and writes nothing', async () => {
    const h = await startHarness()
    const admin = await make(h, { default: DEFAULT })
    await expect(create(admin, misshapen)).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(await storedText(h.adapter)).toBe('<none>')
    await create(admin)
    const before = await storedText(h.adapter)
    await expect(
      admin.updateExperiment({ name: 'paywall-2026' }, { variations: [misshapen] }),
    ).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(await storedText(h.adapter)).toBe(before)
  })

  it('checks a locale overlay merged over its base', async () => {
    const h = await startHarness()
    const admin = await make(h, { default: DEFAULT })
    const locales = { es: { trialDays: 'siete' } }
    await expect(
      admin.createExperiment(
        { name: 'paywall-2026' },
        { ...control, locales },
        [{ ...slideshow, locales }],
        [50, 50],
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(await storedText(h.adapter)).toBe('<none>')
  })

  it('takes a validate alone, and counts a throw as a failure', async () => {
    const h = await startHarness()
    const admin = await make(h, { validate: isShort })
    const long = { name: 'slideshow', data: { layout: 'a', trialDays: 30 } }
    await expect(create(admin, long)).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    const throwing = await make(h, {
      validate: (_payload): _payload is Payload => {
        throw new Error('broken')
      },
    })
    await expect(create(throwing)).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(await storedText(h.adapter)).toBe('<none>')
    await create(admin)
    expect((await stored(h.adapter))?.experiments).toHaveLength(1)
  })

  it('lets a validate replace the shape check of the default', async () => {
    const h = await startHarness()
    const validate = (_payload: unknown): _payload is Payload => true
    await create(await make(h, { default: DEFAULT, validate }), misshapen)
    expect((await stored(h.adapter))?.experiments).toHaveLength(1)
  })

  it('refuses a default that is not plain JSON data, as getInstance does', async () => {
    const h = await startHarness()
    const notJson = { layout: 'a', trialDays: new Date() } as unknown as Payload
    await expect(make(h, { default: notJson })).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
      message: 'the default must be plain JSON data',
    })
  })

  it('refuses a default that fails its own validate, as getInstance does', async () => {
    const h = await startHarness()
    const long = { layout: 'a', trialDays: 30 }
    await expect(make(h, { default: long, validate: isShort })).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
      message: 'the default fails its own validate',
    })
  })

  it('refuses a validate that is not a function, as getInstance does', async () => {
    const h = await startHarness()
    const checks = { validate: 'yes' } as unknown as PayloadCheckOptions<Payload>
    await expect(make(h, checks)).rejects.toThrow(new TypeError('validate must be a function'))
  })

  it('refuses a default that is given as undefined, as getInstance does', async () => {
    const h = await startHarness()
    const defaults: Record<string, Payload> = {}
    const checks = { default: defaults['chekout'] } as PayloadCheckOptions<Payload>
    await expect(make(h, checks)).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
      message: 'the default must be plain JSON data',
    })
  })

  it('takes null as a default, which only null matches', async () => {
    const h = await startHarness()
    const admin = await make(h, { default: null as unknown as Payload })
    await expect(create(admin)).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    const nothing = { data: null as unknown as Payload }
    await admin.createExperiment(
      { name: 'paywall-2026' },
      { name: 'control', ...nothing },
      [{ name: 'slideshow', ...nothing }],
      [50, 50],
    )
    expect((await stored(h.adapter))?.experiments).toHaveLength(1)
  })

  it('checks only what is written, so a label or notes change works beside a stored bad payload', async () => {
    const h = await startHarness()
    await create(h.runtime.manage<Payload>('paywall'), misshapen)
    const admin = await make(h, { default: DEFAULT })
    await expect(
      admin.updateExperiment({ name: 'paywall-2026' }, { label: 'renamed' }),
    ).resolves.toMatchObject({ label: 'renamed' })
    await expect(
      admin.updateExperiment({ name: 'paywall-2026' }, { notes: { goal: 'a' } }),
    ).resolves.toMatchObject({ notes: { goal: 'a' } })
  })

  it('does not check on activate or swap, so a payload stored without a check can go live', async () => {
    const h = await startHarness()
    const unchecked = h.runtime.manage<Payload>('paywall')
    await create(unchecked, misshapen)
    await unchecked.createExperiment({ name: 'second' }, control, [misshapen], [50, 50])
    const admin = await make(h, { default: DEFAULT })
    await expect(admin.activateExperiment({ name: 'paywall-2026' })).resolves.toMatchObject({
      state: 'live',
    })
    await expect(
      admin.swapExperiment({ name: 'paywall-2026' }, { name: 'second' }),
    ).resolves.toMatchObject({ to: { state: 'live' } })
  })
})

describe('chameleon.manage with a check', () => {
  it('registers no instance and is not compared with the default of getInstance', async () => {
    const h = await startHarness()
    h.runtime.manage('paywall', { default: { other: true } })
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    expect(paywall.default).toEqual(DEFAULT)
    expect(() => h.runtime.manage('paywall', { default: { third: 1 } })).not.toThrow()
    expect(h.runtime.getInstance('paywall', { default: DEFAULT })).toBe(paywall)
  })

  it('rejects the static manage before it reads anything when the default is bad', async () => {
    const h = await startHarness()
    const reads = h.adapter.calls.reads.length
    await expect(
      OpenChameleon.manage('paywall', { storage: h.adapter, default: () => 1 }),
    ).rejects.toMatchObject({ code: 'INVALID_PAYLOAD' })
    expect(h.adapter.calls.reads.length).toBe(reads)
  })
})
