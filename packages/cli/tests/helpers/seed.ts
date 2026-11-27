import type { Harness } from './harness.js'

export const arm = (name: string, data: unknown = { n: 1 }) => ({ name, data: data as never })

/**
 * An instance `paywall` holding a live experiment `live-one`, a stopped `old-one`, a draft
 * `draft-one` and an archived `gone-one`.
 */
export async function seedPaywall(h: Harness, prefix = ''): Promise<void> {
  const handle = await h.manage('paywall', prefix)
  await handle.createExperiment({ name: 'old-one' }, arm('control'), [arm('b')], [50, 50])
  await handle.activateExperiment({ name: 'old-one' })
  await handle.deactivateExperiment({ name: 'old-one' })
  await handle.createExperiment({ name: 'draft-one' }, arm('control'), [arm('b')], [50, 50])
  await handle.createExperiment(
    { name: 'live-one', label: 'Live one' },
    arm('control', { layout: 'classic' }),
    [arm('slideshow', { layout: 'slideshow' })],
    [50, 50],
  )
  await handle.activateExperiment({ name: 'live-one' })
  await handle.createExperiment({ name: 'gone-one' }, arm('control'), [arm('b')], [50, 50])
  await handle.archiveExperiment({ name: 'gone-one' })
}

/** The experiment `name` of `instance` as the store holds it now. */
export async function stored(h: Harness, instance: string, name: string, prefix = '') {
  const handle = await h.manage(instance, prefix)
  const all = [...handle.getAllExperiments(), ...(await handle.getAllArchivedExperiments())]
  return all.find((experiment) => experiment.name === name)
}
