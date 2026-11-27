import { mkdir, writeFile } from 'node:fs/promises'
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

/** One experiment record as `aws-chameleon` 2.0.4 filed it in `index.json` or `archive.json`. */
export function oldExperiment(instance: string, spec: OldExperimentSpec) {
  const key = `${spec.name}-${spec.id}`
  const arms = [spec.control, ...spec.variations]
  const control = oldArm(instance, key, spec.control)
  const variations = spec.variations.map((arm) => oldArm(instance, key, arm))
  const translationsMap = Object.fromEntries(
    arms.map((arm) => [armKey(arm), { default: {}, ...(spec.translations?.[armKey(arm)] ?? {}) }]),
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
      translatedVariationsMap: {},
      createdAt: spec.createdAt ?? T.created,
      activatedAt: spec.activatedAt === undefined ? null : spec.activatedAt,
      archivedAt: spec.archivedAt === undefined ? null : spec.archivedAt,
      ...(spec.activations === undefined ? {} : { activatedDeactivatedAtMap: spec.activations }),
      ...(spec.archivals === undefined ? {} : { archivedUnarchivedAtMap: spec.archivals }),
    },
  }
}

export interface OldInstanceSpec {
  readonly template?: unknown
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
    hashSeed: 17,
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

/** Put an instance in the mocked bucket under `prefix` (which ends in `/` or is empty). */
export function seedOld(h: Harness, prefix: string, instance: string, spec: OldInstanceSpec): void {
  for (const [key, text] of Object.entries(oldFiles(instance, spec))) {
    h.fake.seed(`${prefix}${key}`, new TextEncoder().encode(text))
  }
}

/** Write an instance into a local folder, as `aws s3 sync` would copy it. */
export async function writeOldDir(
  root: string,
  instance: string,
  spec: OldInstanceSpec,
): Promise<void> {
  for (const [key, text] of Object.entries(oldFiles(instance, spec))) {
    await mkdir(dirname(join(root, key)), { recursive: true })
    await writeFile(join(root, key), text)
  }
}
