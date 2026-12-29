import { describe, expect, it } from 'vitest'
import { RATE_LIMIT_WINDOW_MS, Reporter } from '@/runtime/reporter.js'
import type { ErrorInfo, LogFields } from '@/runtime/types.js'
import { arm, bytesOf, doc, FakeClock, startHarness } from '../helpers/runtime-kit.js'

function reporter() {
  const clock = new FakeClock()
  const logged: { level: string; fields: LogFields }[] = []
  const errors: ErrorInfo[] = []
  const log =
    (level: string) =>
    (_message: string, fields: LogFields): void => {
      logged.push({ level, fields })
    }
  const r = new Reporter({
    logger: { info: log('info'), warn: log('warn'), error: log('error') },
    publish: (info) => errors.push(info),
    clock,
  })
  return { r, clock, logged, errors }
}

describe('one line per code per instance per minute, shared by the logger and the error event', () => {
  it('writes the first line and drops repeats inside the minute, for logger and the error event alike', () => {
    const { r, clock, logged, errors } = reporter()
    const line = { code: 'INVALID_ID', instance: 'paywall', message: 'm' } as const
    for (let i = 0; i < 100; i++) r.emit(line)
    expect(logged).toHaveLength(1)
    expect(errors).toHaveLength(1)
    return clock.advance(RATE_LIMIT_WINDOW_MS - 1).then(() => {
      expect(r.emit(line)).toBe(false)
      return clock.advance(1).then(() => {
        expect(r.emit(line)).toBe(true)
        expect(logged).toHaveLength(2)
        expect(errors).toHaveLength(2)
      })
    })
  })

  it('keeps a separate allowance for each code and each instance', () => {
    const { r, logged, errors } = reporter()
    r.emit({ code: 'INVALID_ID', instance: 'a', message: 'm' })
    r.emit({ code: 'INVALID_ID', instance: 'b', message: 'm' })
    r.emit({ code: 'INVALID_PAYLOAD', instance: 'a', message: 'm' })
    r.emit({ code: 'INVALID_ID', message: 'm' })
    r.emit({ code: 'INVALID_ID', instance: 'a', message: 'm' })
    expect(logged).toHaveLength(4)
    expect(errors).toHaveLength(4)
  })

  it('writes an info line to the logger only, never to the error event, under the same limit', () => {
    const { r, logged, errors } = reporter()
    expect(r.emit({ code: 'CONFIG_RECOVERED', message: 'm' })).toBe(true)
    expect(r.emit({ code: 'CONFIG_RECOVERED', message: 'm' })).toBe(false)
    expect(logged.map((l) => l.level)).toEqual(['info'])
    expect(errors).toEqual([])
  })

  it('passes the same code and message to the logger and the error event', () => {
    const { r, errors } = reporter()
    r.emit({ code: 'INVALID_ID', instance: 'a', message: 'the message' })
    expect(errors).toEqual([
      { code: 'INVALID_ID', level: 'warn', instance: 'a', message: 'the message' },
    ])
  })

  it('limits a failure that repeats on every refresh: logger and the error event see the same lines', async () => {
    const h = await startHarness(async (a) => a.put('paywall', doc()))
    await h.adapter.put('paywall', bytesOf('{"formatVersion":2,"experiments":[{"__proto__":1}]}'))
    for (let i = 0; i < 6; i++) await h.clock.advance(30_000)
    // Refreshes at 30, 60, 90, 120, 150, 180 s: lines at 30, 90 and 150 s.
    expect(h.lines('DOCUMENT_REFUSED')).toHaveLength(3)
    expect(h.errors.filter((e) => e.code === 'DOCUMENT_REFUSED')).toHaveLength(3)
  })

  it('limits INVALID_PAYLOAD found at getInstance and again at a refresh within the minute', async () => {
    const h = await startHarness(async (a) =>
      a.put('paywall', doc({ state: 'live', control: arm('control', { layout: 1 }) })),
    )
    h.runtime.getInstance('paywall', { default: { layout: 'classic', trialDays: 7 } })
    await h.adapter.put('paywall', doc({ state: 'live', control: arm('control', { layout: 2 }) }))
    await h.clock.advance(30_000)
    expect(h.lines('INVALID_PAYLOAD')).toHaveLength(1)
    expect(h.errors.filter((e) => e.code === 'INVALID_PAYLOAD')).toHaveLength(1)
  })
})
