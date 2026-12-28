/**
 * Compare what the old library served with what the new one serves from a document. The old side
 * is the old store's JSON as read (`old-live.ts`) and the old arithmetic (`old-assign.ts`); the new
 * side is the finished document's bytes, opened with a library on a copy, so nothing here can write
 * to a store and nothing the converter worked out is believed.
 */
import { createReadStream } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { OpenChameleon } from 'openchameleon'
import type { Instance, JsonValue } from 'openchameleon'
import { instanceKey } from 'openchameleon/adapter-kit'
import { RefusedError } from '../errors.js'
import { scratchStore } from '../scratch-store.js'
import { localeOf } from './locale-tag.js'
import { oldArmIndex, oldPosition } from './old-assign.js'
import type { OldLive } from './old-live.js'
import { isTree } from './old-json.js'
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

/** One old live experiment and the document that should now serve it. */
export interface Checkable {
  /** The old instance name, as the report shows it. */
  readonly oldInstance: string
  readonly instance: string
  readonly defaultValue: JsonValue
  /** The application passes its own `validate`, so the shape of the default is not checked. */
  readonly ownValidate: boolean
  readonly old: OldLive
  /** The document to serve from; `undefined` when there is none, so everything differs. */
  readonly bytes: Uint8Array | undefined
}

export interface Proof extends Payloads {
  /** Why some id would get another arm, when one would. */
  readonly assignment: string | undefined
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
  /** The live experiment's name and arm names, control first. */
  readonly experiment: string
  readonly arms: readonly string[]
  /** The seed the document holds for it. */
  readonly seed: unknown
  readonly close: () => Promise<void>
}

const accepts = (_: unknown): _ is JsonValue => true

async function open(target: Checkable): Promise<Opened> {
  const nothing = { instance: undefined, experiment: '', arms: [], seed: undefined }
  if (target.bytes === undefined) return { ...nothing, close: () => Promise.resolve() }
  const key = instanceKey(target.instance) as string
  const chameleon = await OpenChameleon.create({
    storage: scratchStore({ key, bytes: target.bytes }),
    logger: SILENT,
  })
  const close = (): Promise<void> => chameleon.close()
  const instance = chameleon.getInstance<JsonValue>(target.instance, {
    default: target.defaultValue,
    ...(target.ownValidate ? { validate: accepts } : {}),
  })
  const live = instance.getAllExperiments().find((experiment) => experiment.state === 'live')
  if (live === undefined) return { ...nothing, close }
  const document = JSON.parse(new TextDecoder().decode(target.bytes)) as {
    experiments: { name: string; seed: unknown }[]
  }
  return {
    instance,
    experiment: live.name,
    arms: [live.control, ...live.variations].map((arm) => arm.name),
    seed: document.experiments.find((one) => one.name === live.name)?.seed,
    close,
  }
}

/** The arm's payload the new library serves for a request, or `undefined` when it cannot. */
function servedData(opened: Opened, arm: string, locale: string | null): unknown {
  try {
    const result = opened.instance?.getVariation('check', {
      force: { experiment: opened.experiment, variation: arm },
      ...(locale === null ? {} : { locale }),
    })
    return (result as { readonly data: unknown } | undefined)?.data
  } catch {
    return undefined
  }
}

/** The finished translations the old library held for one arm: locale to stored arm. */
function translationsOf(old: OldLive, armKey: string): Record<string, unknown> {
  const map = isTree(old.translated) ? old.translated[armKey] : undefined
  return isTree(map) ? map : {}
}

/** The tags the old library held a translation for, on any arm; it never looked up an empty one. */
function storedLocales(old: OldLive): string[] {
  const tags = old.arms.flatMap((arm) => Object.keys(translationsOf(old, arm.key)))
  return [...new Set(tags)].filter((tag) => tag !== '').sort()
}

/** Requests near a stored tag that the old library, matching text exactly, did not translate. */
function nearTags(tag: string): { readonly request: string; readonly shown: string }[] {
  const canonical = localeOf(tag)
  if (canonical === undefined) return []
  const near = canonical === tag ? [] : [{ request: canonical, shown: canonical }]
  if (!canonical.includes('-')) {
    near.push({ request: `${canonical}-ZZ`, shown: `${canonical}-<a region>` })
  }
  return near
}

/** For each locale one arm has a translation for, the first of its tags that reads as it. */
function byCanonical(byLocale: Record<string, unknown>): ReadonlyMap<string, string> {
  const first = new Map<string, string>()
  for (const tag of Object.keys(byLocale)) {
    const locale = tag === '' ? undefined : localeOf(tag)
    if (locale !== undefined && !first.has(locale)) first.set(locale, tag)
  }
  return first
}

/**
 * Whether a request is answered with `was`, worked out once per payload object: many locales of an
 * arm are answered with the same one, which can be large.
 */
function comparer(opened: Opened): (arm: string, locale: string | null, was: unknown) => boolean {
  const results = new WeakMap<object, Map<unknown, boolean>>()
  return (arm, locale, was) => {
    const data = servedData(opened, arm, locale)
    if (typeof data !== 'object' || data === null) return isDeepStrictEqual(data, was)
    let known = results.get(data)
    if (known === undefined) results.set(data, (known = new Map()))
    let same = known.get(was)
    // Merged overlays have no prototype: compare them as the JSON they are.
    if (same === undefined) {
      known.set(was, (same = isDeepStrictEqual(JSON.parse(JSON.stringify(data)), was)))
    }
    return same
  }
}

/** Every arm's payload, for the base and every stored locale, old against new. */
function comparePayloads(old: OldLive, opened: Opened, defaultValue: JsonValue): Payloads {
  const stored = storedLocales(old)
  const different: PayloadDifference[] = []
  const known: PayloadDifference[] = []
  const storedSet = new Set(stored)
  const serves = comparer(opened)
  old.arms.forEach((oldArm, i) => {
    const arm = opened.arms[i] ?? `#${i}`
    // The old library answered `null`, so the app served its default, for a falsy payload.
    const what = (entry: unknown): unknown => (isTree(entry) && entry.data) || defaultValue
    const base = oldArm.data || defaultValue
    const byLocale = translationsOf(old, oldArm.key)
    const sameLocale = byCanonical(byLocale)
    for (const locale of [null, ...stored]) {
      let was: unknown = base
      if (locale !== null && Object.hasOwn(byLocale, locale) && byLocale[locale]) {
        was = what(byLocale[locale])
      } else if (locale !== null) {
        // The same locale written another way is one locale now, so it gets that translation.
        const canonical = localeOf(locale)
        const other = canonical === undefined ? undefined : sameLocale.get(canonical)
        if (other !== undefined) {
          was = what(byLocale[other])
          if (!isDeepStrictEqual(was, base)) known.push({ arm, locale })
        }
      }
      if (!serves(arm, locale, was)) different.push({ arm, locale })
    }
    for (const { request, shown } of stored.flatMap(nearTags)) {
      if (storedSet.has(request)) continue
      if (!serves(arm, request, base)) known.push({ arm, locale: shown })
    }
  })
  return { different, known }
}

const BUCKETS = 10_000

/** One id for each of the old library's 10,000 positions under `seed`. */
function idPerPosition(seed: number): readonly string[] {
  const ids = new Array<string>(BUCKETS)
  for (let n = 0, found = 0; found < BUCKETS; n += 1) {
    const id = `p${n}`
    const position = oldPosition(id, seed)
    if (ids[position] !== undefined) continue
    ids[position] = id
    found += 1
  }
  return ids
}

/** True when the new library gives this id the arm the old one gave it. */
function sameArm(target: Checkable, opened: Opened, id: string): boolean {
  const { old } = target
  const index = oldArmIndex(id, old.arms.length, old.splits, old.seed as number)
  const result = opened.instance?.getVariation(id)
  return (
    index !== null &&
    result?.experiment === opened.experiment &&
    result.variation === opened.arms[index]
  )
}

/**
 * Why some id would move. Both libraries hash an id the same way and scale the hash to 10,000
 * positions the same way, so equal 32-bit seeds and the same arm at every position mean the same
 * arm for every text id the new library takes.
 */
function assignmentProblem(target: Checkable, opened: Opened): string | undefined {
  const { seed } = target.old
  if (opened.instance === undefined) return 'the new document has no live experiment'
  if (typeof seed !== 'number' || !Number.isFinite(seed) || opened.seed !== seed >>> 0) {
    return 'the new seed does not hash as the old one did'
  }
  if (opened.arms.length !== target.old.arms.length) return 'the arms are not the same number'
  const moved = idPerPosition(seed).filter((id) => !sameArm(target, opened, id)).length
  return moved === 0
    ? undefined
    : `${moved} of 10,000 positions would get another arm than the old library gave`
}

/** Prove one old live experiment against the document: every position, every arm, every locale. */
export async function prove(target: Checkable): Promise<Proof> {
  const opened = await open(target)
  try {
    return {
      assignment: assignmentProblem(target, opened),
      ...comparePayloads(target.old, opened, target.defaultValue),
    }
  } finally {
    await opened.close()
  }
}

const NOT_UTF8 =
  'the ids file is UTF-16 or holds NUL bytes: save it as UTF-8 text, one id per line, and run again'

/** Refuse a UTF-16 file by its byte-order mark; one with no mark is caught by its NUL bytes. */
async function refuseUtf16(file: string): Promise<void> {
  const handle = await openFile(file, 'r')
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(2), 0, 2, 0)
    const mark = bytesRead === 2 ? buffer.readUInt16BE(0) : 0
    if (mark === 0xfffe || mark === 0xfeff) throw new RefusedError(NOT_UTF8)
  } finally {
    await handle.close()
  }
}

/**
 * Read the ids file line by line (blank lines ignored) and compare, for every live experiment, the
 * arm of each id and every arm's payloads through the real `getVariation`. No id is kept or
 * returned.
 */
export async function checkIds(targets: readonly Checkable[], file: string): Promise<Check> {
  await refuseUtf16(file)
  const opened: Opened[] = []
  try {
    for (const target of targets) opened.push(await open(target))
    const moved = targets.map(() => 0)
    let ids = 0
    const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
    let first = true
    for await (const line of lines) {
      if (line.includes('\0')) throw new RefusedError(NOT_UTF8)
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
      experiment: (opened[i] as Opened).experiment,
      compared: ids,
      movedIds: moved[i] as number,
      ...comparePayloads(target.old, opened[i] as Opened, target.defaultValue),
    }))
    const differs = ids === 0 || experiments.some((e) => e.movedIds > 0 || e.different.length > 0)
    return { ids, experiments, differs }
  } finally {
    await Promise.all(opened.map((one) => one.close()))
  }
}
