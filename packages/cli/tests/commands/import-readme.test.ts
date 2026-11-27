import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAKE_BUCKET, harness, type Harness } from '../helpers/harness.js'
import { T, seedOld } from '../helpers/old-bucket.js'

let h: Harness
beforeEach(async () => {
  h = await harness()
})
afterEach(() => h.cleanup())

/** The worked example of the package README: the command and the report it prints. */
async function readmeExample(): Promise<string> {
  const text = await readFile(new URL('../../README.md', import.meta.url), 'utf8')
  const start = text.indexOf('$ openchameleon import --from-bucket old-experiments')
  expect(start, 'the README example is there').toBeGreaterThan(-1)
  const lines = text.slice(start).split('\n')
  const end = lines.indexOf('```')
  return lines.slice(1, end).join('\n')
}

describe('the worked example of the CLI README', () => {
  it('is what a dry run prints for the bucket it describes', async () => {
    seedOld(h, 'prod/', 'paywall', {
      active: 'Paywall Test (2020)-1587',
      experiments: [
        {
          name: 'Paywall Test (2020)',
          id: 1587,
          control: {
            name: 'Control',
            id: 1588,
            data: {
              headline: { title: 'Try it free' },
              cta: [{ label: 'Start' }, { label: 'Skip' }],
            },
          },
          variations: [
            {
              name: 'Big Button',
              id: 1589,
              data: {
                headline: { title: 'Try it today' },
                cta: [{ label: 'Start now' }, { label: 'Skip' }],
              },
            },
          ],
          splits: [50, 50],
          translations: {
            'Control-1588': {
              es: {
                'headline.title': 'Pruébalo gratis',
                'cta[0].label': 'Empezar',
                'cta[1].label': 'Omitir',
              },
            },
          },
          activatedAt: T.activated,
          activations: { [String(T.activated)]: null },
        },
        {
          name: 'Header Colour',
          id: 1600,
          control: { name: 'Control', id: 1601, data: { headline: { title: 'a' }, cta: [] } },
          variations: [{ name: 'Dark', id: 1602, data: { headline: { title: 'b' }, cta: [] } }],
        },
      ],
    })
    seedOld(h, 'prod/', 'checkout', {
      experiments: [
        {
          name: 'One Page',
          id: 1,
          control: { name: 'Control', id: 2, data: { steps: 3 } },
          variations: [{ name: 'Short', id: 3, data: { steps: 1 } }],
        },
      ],
    })
    await h.write(
      'defaults.json',
      JSON.stringify({
        paywall: { headline: { title: 'Welcome' }, cta: [] },
        checkout: { steps: 3 },
      }),
    )
    const outcome = await h.run(
      'import',
      '--from-bucket',
      FAKE_BUCKET,
      '--from-prefix',
      'prod/',
      '--bucket',
      FAKE_BUCKET,
      '--prefix',
      'app/',
      '--defaults',
      'defaults.json',
    )
    expect(outcome.code).toBe(0)
    const printed = outcome.stdout
      .replace(`bucket '${FAKE_BUCKET}'`, "bucket 'old-experiments'")
      .trimEnd()
    expect(printed).toBe((await readmeExample()).trimEnd())
  })
})
