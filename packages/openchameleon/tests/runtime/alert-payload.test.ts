import { describe, expect, it } from 'vitest'
import { doc, startHarness } from '../helpers/runtime-kit.js'

const INTERVAL = 30_000

describe('the alert events carry no prefix field (an adapter keeps its root to itself)', () => {
  it('REFRESH_FAILED, CONFIG_STALE and CONFIG_RECOVERED: neither the log fields nor the onError payload have a prefix key', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc({ state: 'live' })))
    h.adapter.listFault = 'unreachable'
    await h.clock.advance(11 * INTERVAL)
    h.adapter.listFault = undefined
    await h.clock.advance(INTERVAL)

    const codes = ['REFRESH_FAILED', 'CONFIG_STALE', 'CONFIG_RECOVERED']
    for (const code of codes) {
      const lines = h.lines(code)
      expect(lines.length, code).toBeGreaterThan(0)
      for (const line of lines) expect(Object.keys(line.fields), code).not.toContain('prefix')
    }
    expect(h.errors.map((e) => e.code)).toEqual(['REFRESH_FAILED', 'CONFIG_STALE'])
    for (const info of h.errors) expect(Object.keys(info)).not.toContain('prefix')
  })
})
