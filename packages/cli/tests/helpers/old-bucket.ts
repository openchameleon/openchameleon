import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Harness } from './harness.js'

/** Milliseconds for fixed moments, so history times can be compared exactly. */
export const T = {
  created: Date.UTC(2021, 0, 5, 10, 0, 0, 123),
  activated: Date.UTC(2021, 0, 6, 9, 30, 0, 0),
  deactivated: Date.UTC(2021, 0, 20, 17, 45, 0, 500),
  activatedAgain: Date.UTC(2021, 1, 2, 8, 0, 0, 0),
  archived: Date.UTC(2021, 2, 1, 12, 0, 0, 0),
  unarchived: Date.UTC(2021, 2, 9, 12, 0, 0, 0),
}

export interface OldArmSpec {
  readonly name: string
  readonly id: number | string
  readonly data: unknown
}

export interface OldExperimentSpec {
  readonly name: string
  readonly id: number | string
  readonly control: OldArmSpec
  readonly variations: readonly OldArmSpec[]
  readonly splits?: readonly unknown[]
  /** Arm `name-id` to locale to `{ path: translated text }`, beside the `default` map the old library kept. */
  readonly translations?: Record<string, Record<string, Record<string, unknown>>>
  readonly createdAt?: number
  readonly activatedAt?: number | null
  readonly activations?: Record<string, number | null>
  readonly archivedAt?: number | null
  readonly archivals?: Record<string, number | null>
}

const armKey = (arm: OldArmSpec): string => `${arm.name}-${arm.id}`

function oldArm(instance: string, experimentKey: string, arm: OldArmSpec) {
  return {
    name: arm.name,
    id: arm.id,
    data: arm.data,
    url: `${instance}/${experimentKey}/${armKey(arm)}.json`,
  }
}

/** The payload with each path set, as the old library's `_.set` did it, missing objects made. */
function translated(data: unknown, paths: Record<string, unknown>): unknown {
  const out = structuredClone(data) as Record<string, unknown>
  for (const [path, value] of Object.entries(paths)) {
    const steps = path.replace(/\[(\d+)\]/g, '.$1').split('.')
    let node = out
    steps.slice(0, -1).forEach((step, i) => {
      node[step] ??= /^\d+$/.test(steps[i + 1] as string) ? [] : {}
      node = node[step] as Record<string, unknown>
    })
    node[steps.at(-1) as string] = value
  }
  return out
}

/** One experiment record as `aws-chameleon` 2.0.4 filed it in `index.json` or `archive.json`. */
export function oldExperiment(instance: string, spec: OldExperimentSpec) {
  const key = `${spec.name}-${spec.id}`
  const arms = [spec.control, ...spec.variations]
  const control = oldArm(instance, key, spec.control)
  const variations = spec.variations.map((arm) => oldArm(instance, key, arm))
  const translationsMap = Object.fromEntries(
    arms.map((arm) => [armKey(arm), { default: {}, ...(spec.translations?.[armKey(arm)] ?? {}) }]),
  )
  const translatedVariationsMap = Object.fromEntries(
    [control, ...variations].map((arm, i) => {
      const own = armKey(arms[i] as OldArmSpec)
      const byLocale = Object.entries(spec.translations?.[own] ?? {}).map(([locale, paths]) => [
        locale,
        { ...arm, data: translated(arm.data, paths) },
      ])
      return [own, Object.fromEntries(byLocale)]
    }),
  )
  return {
    key,
    record: {
      name: spec.name,
      id: spec.id,
      control,
      variations,
      splits: spec.splits ?? [],
      variationsMap: Object.fromEntries(
        [control, ...variations].map((arm) => [`${arm.name}-${arm.id}`, arm]),
      ),
      translationsMap,
      translatedVariationsMap,
      createdAt: spec.createdAt ?? T.created,
      activatedAt: spec.activatedAt === undefined ? null : spec.activatedAt,
      archivedAt: spec.archivedAt === undefined ? null : spec.archivedAt,
      ...(spec.activations === undefined ? {} : { activatedDeactivatedAtMap: spec.activations }),
      ...(spec.archivals === undefined ? {} : { archivedUnarchivedAtMap: spec.archivals }),
    },
  }
}

/**
 * An experiment whose translations multiply past both limits: its second arm is a long list with no
 * translation of its own, so the whole list would be repeated for each of the control's locales.
 */
export function overSize(name: string, more: Partial<OldExperimentSpec> = {}): OldExperimentSpec {
  return {
    name,
    id: 1,
    control: { name: 'Control', id: 1, data: ['a'] },
    variations: [{ name: 'B', id: 2, data: Array.from({ length: 1000 }, () => 1) }],
    splits: [50, 50],
    translations: {
      'Control-1': Object.fromEntries(
        Array.from({ length: 600 }, (_, i) => [`en-x-l${i}`, { '0': 'z' }]),
      ),
    },
    ...more,
  }
}

export interface OldInstanceSpec {
  readonly template?: unknown
  /** The stored seed; `'none'` leaves the field out, as an instance made without options does. */
  readonly hashSeed?: unknown
  /** The `name-id` of the live experiment. */
  readonly active?: string
  readonly experiments: readonly OldExperimentSpec[]
  readonly archived?: readonly OldExperimentSpec[]
}

/** The files `aws-chameleon` 2.0.4 keeps for one instance: `<instance>/index.json` and, when anything was archived, `archive.json`. */
export function oldFiles(instance: string, spec: OldInstanceSpec): Record<string, string> {
  const index = {
    instanceName: instance,
    activeExperiment: spec.active ?? null,
    experiments: Object.fromEntries(
      spec.experiments.map((experiment) => {
        const made = oldExperiment(instance, experiment)
        return [made.key, made.record]
      }),
    ),
    ...(spec.hashSeed === 'none'
      ? {}
      : { hashSeed: spec.hashSeed === undefined ? 17 : spec.hashSeed }),
    skipTemplateValidation: false,
    template: spec.template ?? { title: '' },
  }
  const files: Record<string, string> = { [`${instance}/index.json`]: JSON.stringify(index) }
  if (spec.archived !== undefined) {
    files[`${instance}/archive.json`] = JSON.stringify({
      instanceName: instance,
      experiments: Object.fromEntries(
        spec.archived.map((experiment) => {
          const made = oldExperiment(instance, experiment)
          return [made.key, made.record]
        }),
      ),
    })
  }
  return files
}

/** The index at the root of the bucket, which lists the instances with a live experiment. */
function rootIndex(held: string | undefined, instance: string, spec: OldInstanceSpec): string {
  const before =
    held === undefined ? [] : (JSON.parse(held) as { activeInstances: string[] }).activeInstances
  const activeInstances = [...before, ...(spec.active === undefined ? [] : [instance])]
  return JSON.stringify({ activeInstances, instancesMap: {} })
}

/** Put an instance in the mocked bucket under `prefix` (which ends in `/` or is empty). */
export function seedOld(h: Harness, prefix: string, instance: string, spec: OldInstanceSpec): void {
  const stored = h.fake.stored(`${prefix}index.json`)
  const held = stored === undefined ? undefined : new TextDecoder().decode(stored)
  const files = { 'index.json': rootIndex(held, instance, spec), ...oldFiles(instance, spec) }
  for (const [key, text] of Object.entries(files)) {
    h.fake.seed(`${prefix}${key}`, new TextEncoder().encode(text))
  }
}

/** Write an instance into a local folder, as `aws s3 sync` would copy it. */
export async function writeOldDir(
  root: string,
  instance: string,
  spec: OldInstanceSpec,
): Promise<void> {
  const held = await readFile(join(root, 'index.json'), 'utf8').catch(() => undefined)
  const files = { 'index.json': rootIndex(held, instance, spec), ...oldFiles(instance, spec) }
  for (const [key, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, key)), { recursive: true })
    await writeFile(join(root, key), text)
  }
}
