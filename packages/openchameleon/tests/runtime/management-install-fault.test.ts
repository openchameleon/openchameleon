import { describe, expect, it, vi } from 'vitest'
import type * as documents from '@/runtime/documents.js'
import { doc, startHarness } from '../helpers/runtime-kit.js'
import { DEFAULT, stored } from '../helpers/management-kit.js'

const fault = vi.hoisted(() => ({ on: false }))

vi.mock('@/runtime/documents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof documents>()
  return {
    ...actual,
    entryOf: (...args: Parameters<typeof actual.entryOf>) => {
      if (fault.on) throw new Error('cannot install')
      return actual.entryOf(...args)
    },
  }
})

describe('a write that landed when this process cannot put it in memory', () => {
  it('still resolves, leaves the store changed, and the next refresh serves it', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    const paywall = h.runtime.getInstance('paywall', { default: DEFAULT })
    fault.on = true
    let stopped
    try {
      stopped = await paywall.deactivateExperiment({ name: 'paywall-2026' })
    } finally {
      fault.on = false
    }
    expect(stopped.state).toBe('stopped')
    expect((await stored(h.adapter))?.experiments[0]?.history.at(-1)?.change).toBe('deactivate')
    expect(paywall.getActiveExperiment()?.name).toBe('paywall-2026')
    await h.clock.advance(31_000)
    expect(paywall.getActiveExperiment()).toBeNull()
  })
})
