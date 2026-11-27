import { it } from 'vitest'
import { activateExperiment, createExperiment, EMPTY_DOCUMENT } from '@/core/lifecycle.js'
import { arm, startHarness } from '../helpers/runtime-kit.js'

// Run on demand with `pnpm --filter openchameleon bench`; it is a measurement, not a gate.
const defaults = { layout: 'classic', trialDays: 7 }
const at = '2026-01-01T00:00:00.000Z'
const stored = activateExperiment(
  createExperiment(
    EMPTY_DOCUMENT,
    {
      name: 'paywall-2026',
      salt: '9f86d081884c7d659a2feaa0c55ad015',
      control: arm('control', defaults, { 'es-MX': { layout: 'clasico' } }),
      variations: [
        arm(
          'slideshow',
          { layout: 'slideshow', trialDays: 7 },
          { 'es-MX': { layout: 'diapositivas' } },
        ),
      ],
      splits: [50, 50],
    },
    { at },
  ),
  'paywall-2026',
  { at },
)
const h = await startHarness((a) => a.put('paywall', stored))
const paywall = h.runtime.getInstance('paywall', { default: defaults })
const ids = Array.from({ length: 1024 }, (_, i) => `user-${i * 7919}`)
let n = 0

const ROUNDS = 5
const OPS = 200_000

/** Operations per second: the best of several timed rounds after a warm-up. */
function measure(run: () => void): number {
  for (let i = 0; i < OPS; i++) run()
  let best = 0
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now()
    for (let i = 0; i < OPS; i++) run()
    best = Math.max(best, (OPS / (performance.now() - start)) * 1000)
  }
  return Math.round(best)
}

it('measures getVariation on a warm snapshot', () => {
  const cases: [string, () => void][] = [
    ['a live experiment, no locale', () => void paywall.getVariation(ids[n++ & 1023] as string)],
    [
      'a live experiment, locale es-MX',
      () => void paywall.getVariation(ids[n++ & 1023] as string, { locale: 'es-MX' }),
    ],
    ['an invalid id (log rate-limited)', () => void paywall.getVariation('')],
    [
      'a forced view',
      () =>
        void paywall.getVariation('u', {
          force: { experiment: 'paywall-2026', variation: 'slideshow' },
        }),
    ],
  ]
  for (const [name, run] of cases)
    console.log(`${name}: ${measure(run).toLocaleString('en-US')} ops/s`)
}, 120_000)
