/**
 * Compare what the old library served with what the new one serves from a document. The old side is
 * its own arithmetic and its own stored translations; the new side is the real `getVariation` of a
 * library opened on a copy of the document, so nothing here can write to a store.
 */
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { OpenChameleon } from 'openchameleon'
import type { Instance, JsonValue } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { scratchStore } from '../scratch-store.js'
import type { ConvertedExperiment } from './convert.js'
import { oldArmIndex } from './old-assign.js'
import { SILENT } from './silent.js'

/** A place where an arm's payload differs: `locale` is `null` for the base payload. */
export interface PayloadDifference {
  readonly arm: string
  readonly locale: string | null
}

export interface Payloads {
  /** Requests the old library answered with a stored payload, and that now get another. */
  readonly different: readonly PayloadDifference[]
  /** Requests the old library did not match to a translation and the new one does: intended. */
  readonly known: readonly PayloadDifference[]
}

/** The instance of one document and the live experiment the old library had on it. */
export interface Checkable {
  /** The old instance name, as the report shows it. */
  readonly oldInstance: string
  readonly instance: string
  readonly defaultValue: JsonValue
  readonly experiment: ConvertedExperiment
  /** The document to serve from; `undefined` when there is none, so everything differs. */
  readonly bytes: Uint8Array | undefined
}

export interface CheckedExperiment extends Payloads {
  readonly instance: string
  readonly experiment: string
  /** Ids compared, and how many of them got another arm. */
  readonly compared: number
  readonly movedIds: number
}

export interface Check {
  /** Ids read from the file. */
  readonly ids: number
  readonly experiments: readonly CheckedExperiment[]
  /** True when an id moved or a payload differs, or there was no id to compare. */
  readonly differs: boolean
}

interface Opened {
  readonly instance: Instance<JsonValue> | undefined
  readonly close: () => Promise<void>
}

async function open(target: Checkable): Promise<Opened> {
  if (target.bytes === undefined) return { instance: undefined, close: () => Promise.resolve() }
  const key = instanceKey(target.instance) as string
  const chameleon = await OpenChameleon.create({
    storage: scratchStore({ key, bytes: target.bytes }),
    logger: SILENT,
  })
  return {
    instance: chameleon.getInstance<JsonValue>(target.instance, { default: target.defaultValue }),
    close: () => chameleon.close(),
  }
}

/** The arm's payload the new library serves for a request, or `undefined` when it cannot. */
function served(
  instance: Instance<JsonValue> | undefined,
  experiment: ConvertedExperiment,
  arm: string,
  locale: string | null,
): unknown {
  try {
    const result = instance?.getVariation('check', {
      force: { experiment: experiment.newName, variation: arm },
      ...(locale === null ? {} : { locale }),
    })
    // Merged overlays have no prototype: compare them as the JSON they are.
    return result === undefined
      ? undefined
      : (JSON.parse(JSON.stringify((result as { readonly data: unknown }).data)) as unknown)
  } catch {
    return undefined
  }
}

/** The tags the old library held a translation for, on any arm. */
function storedLocales(experiment: ConvertedExperiment): string[] {
  const { served: translated, translations } = experiment.source
  const tags = [...Object.values(translated), ...Object.values(translations)].flatMap((byLocale) =>
    Object.keys(byLocale),
  )
  return [...new Set(tags)].filter((tag) => tag !== 'default').sort()
}

/** Requests near a stored tag that the old library, matching text exactly, did not translate. */
function nearTags(tag: string): { readonly request: string; readonly shown: string }[] {
  let canonical: string
  try {
    canonical = Intl.getCanonicalLocales(tag)[0] as string
  } catch {
    return []
  }
  const near = canonical === tag ? [] : [{ request: canonical, shown: canonical }]
  if (!canonical.includes('-')) {
    near.push({ request: `${canonical}-ZZ`, shown: `${canonical}-<a region>` })
  }
  return near
}

/** Every arm's payload, for the base and every stored locale, old against new. */
export function comparePayloads(
  experiment: ConvertedExperiment,
  instance: Instance<JsonValue> | undefined,
  defaultValue: JsonValue,
): Payloads {
  const stored = storedLocales(experiment)
  const { source } = experiment
  const different: PayloadDifference[] = []
  const known: PayloadDifference[] = []
  ;[source.control, ...source.variations].forEach((old, i) => {
    const arm = experiment.arms[i]?.newName as string
    // The old library answered `null`, so the app served its default, for a falsy payload.
    const base = old.data || defaultValue
    const byLocale = source.served[old.key] ?? {}
    for (const locale of [null, ...stored]) {
      const translated = locale === null ? undefined : byLocale[locale]
      const was = translated === undefined ? base : (translated ?? defaultValue)
      if (!isDeepStrictEqual(served(instance, experiment, arm, locale), was)) {
        different.push({ arm, locale })
      }
    }
    for (const { request, shown } of stored.flatMap(nearTags)) {
      if (stored.includes(request)) continue
      if (!isDeepStrictEqual(served(instance, experiment, arm, request), base)) {
        known.push({ arm, locale: shown })
      }
    }
  })
  return { different, known }
}

/** `comparePayloads` against a document's bytes. */
export async function checkPayloads(target: Checkable): Promise<Payloads> {
  const opened = await open(target)
  try {
    return comparePayloads(target.experiment, opened.instance, target.defaultValue)
  } finally {
    await opened.close()
  }
}

/** True when the new library gives this id the arm the old one gave it. */
function sameArm(target: Checkable, opened: Opened, id: string): boolean {
  const { experiment } = target
  const index = oldArmIndex(
    id,
    experiment.arms.length,
    experiment.source.splits,
    experiment.seed as number,
  )
  const result = opened.instance?.getVariation(id)
  return (
    index !== null &&
    result?.experiment === experiment.newName &&
    result.variation === experiment.arms[index]?.newName
  )
}

/**
 * Read the ids file line by line (blank lines ignored) and compare, for every live experiment, the
 * arm of each id and every arm's payloads. No id is kept or returned.
 */
export async function checkIds(targets: readonly Checkable[], file: string): Promise<Check> {
  const opened: Opened[] = []
  try {
    for (const target of targets) opened.push(await open(target))
    const moved = targets.map(() => 0)
    let ids = 0
    const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
    let first = true
    for await (const line of lines) {
      // A byte-order mark is an editor's, not part of the first id.
      const id = first ? line.replace(/^\uFEFF/, '') : line
      first = false
      if (id.trim() === '') continue
      ids += 1
      targets.forEach((target, i) => {
        if (!sameArm(target, opened[i] as Opened, id)) moved[i] = (moved[i] as number) + 1
      })
    }
    const experiments = targets.map((target, i) => ({
      instance: target.oldInstance,
      experiment: target.experiment.newName,
      compared: ids,
      movedIds: moved[i] as number,
      ...comparePayloads(target.experiment, opened[i]?.instance, target.defaultValue),
    }))
    const differs = ids === 0 || experiments.some((e) => e.movedIds > 0 || e.different.length > 0)
    return { ids, experiments, differs }
  } finally {
    await Promise.all(opened.map((one) => one.close()))
  }
}
