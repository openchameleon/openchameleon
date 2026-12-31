import { isDeepStrictEqual } from 'node:util'
import type { ArmInput, Experiment, JsonValue } from 'openchameleon'
import { readDefault } from '../default-check.js'
import { UsageError } from '../errors.js'
import { readUpdateFile, type UpdateFile } from '../experiment-file.js'
import type { Command } from './command.js'
import { applyChange, locate, noteUnchecked, writeResult, type Difference } from './change.js'

type Listed = Experiment<JsonValue>

/** An arm as the diff compares it: a missing `locales` is the empty overlay set, as the library stores it. */
interface AnyArm {
  readonly name: string
  readonly data: unknown
  readonly locales?: object
}
const armOf = (arm: AnyArm | undefined) =>
  arm === undefined ? null : { name: arm.name, data: arm.data, locales: arm.locales ?? {} }

/** Whether two values are the same JSON: the order of an object's keys does not count. */
const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(asJson(a), asJson(b))
const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown

/**
 * What the file would change, from the experiment as it is now. Only a difference is listed. This is
 * for showing; the library decides what is allowed and what is written. A draft that was not created
 * with `continueFrom` and is given splits is reshaped, so its variations are replaced as a whole,
 * and the diff shows them that way.
 */
function differencesOf(before: Listed, file: UpdateFile): Difference[] {
  const differences: Difference[] = []
  if (file.control !== undefined) {
    const was = armOf(before.control)
    const will = armOf(file.control)
    if (!same(was, will)) differences.push({ field: 'control', before: was, after: will })
  }
  if (file.variations !== undefined) {
    const reshaped =
      before.state === 'draft' && before.continueFrom === undefined && file.splits !== undefined
    if (reshaped) {
      const was = (before.variations as unknown as readonly AnyArm[]).map((arm) => armOf(arm))
      const will = (file.variations as unknown as readonly AnyArm[]).map((arm) => armOf(arm))
      if (!same(was, will)) differences.push({ field: 'variations', before: was, after: will })
    } else {
      const held = before.variations as unknown as readonly AnyArm[]
      for (const given of file.variations as readonly ArmInput<JsonValue>[]) {
        const was = armOf(held.find((candidate) => candidate.name === given.name))
        const will = armOf(given)
        if (!same(was, will)) {
          differences.push({ field: `variations.${given.name}`, before: was, after: will })
        }
      }
    }
  }
  if (file.splits !== undefined && !same(before.splits, file.splits)) {
    differences.push({ field: 'splits', before: before.splits, after: file.splits })
  }
  return differences
}

/** What `--label`, `--note` and `--clear-notes` would change. */
function aboutDifferences(
  before: Listed,
  label: string | undefined,
  notes: Readonly<Record<string, string>> | undefined,
): Difference[] {
  const differences: Difference[] = []
  if (label !== undefined && before.label !== label) {
    differences.push({ field: 'label', before: before.label ?? null, after: label })
  }
  if (notes !== undefined && !same(before.notes ?? {}, notes)) {
    const after = Object.keys(notes).length === 0 ? null : notes
    differences.push({ field: 'notes', before: before.notes ?? null, after })
  }
  return differences
}

export const update: Command = {
  name: 'update',
  usage: '<instance> <experiment> [file]',
  summary:
    'fix payloads, overlays or (for a never-live draft) splits from a file as a new revision, or change the label (--label) or notes (--note, --clear-notes) alone',
  arguments: { min: 2, max: 3 },
  async run(context) {
    const [instance, name, path] = context.args as [string, string, string | undefined]
    const { label } = context
    if (context.flags.notes !== undefined && context.flags.clearNotes) {
      throw new UsageError('give --note or --clear-notes, not both')
    }
    const notes = context.flags.clearNotes ? {} : context.flags.notes
    // What the flags change: the fields that move nobody.
    const about = {
      ...(label === undefined ? {} : { label }),
      ...(notes === undefined ? {} : { notes }),
    }
    const flagged = label !== undefined || notes !== undefined
    if (path !== undefined && flagged) {
      throw new UsageError(
        'give a file or --label, --note and --clear-notes, not both: these add no revision, a file change adds one',
      )
    }
    if (path === undefined && !flagged) {
      throw new UsageError(
        'nothing to change: give a file of { "control"?, "variations"?, "splits"? }, --label <text>, --note <key=value> or --clear-notes',
      )
    }
    const file = path === undefined ? undefined : await readUpdateFile(context.io.cwd, path)
    const arms = [
      ...(file?.control === undefined ? [] : [file.control]),
      ...(file?.variations ?? []),
    ]
    if (arms.length === 0 && context.flags.default !== undefined) {
      throw new UsageError('--default checks payloads, and this change has none')
    }
    const defaultValue = await readDefault(context.io.cwd, context.flags.default)
    const { plan, result: experiment } = await applyChange(context, instance, {
      plan: (experiments) => {
        const before = locate(experiments, instance, name)
        const differences: Difference[] =
          file === undefined ? aboutDifferences(before, label, notes) : differencesOf(before, file)
        // A label or notes alone moves nobody, so only a content change to a live experiment asks for a yes.
        return {
          summary: `update '${name}' in '${instance}'`,
          differences,
          confirm:
            file !== undefined && before.state === 'live' && differences.length > 0
              ? 'the experiment is live: users get the change as servers refresh, and it adds a revision'
              : null,
        }
      },
      call: (handle, options) => handle.updateExperiment({ name }, file ?? about, options),
      ...(defaultValue === undefined ? {} : { check: { defaultValue, arms } }),
    })
    if (defaultValue === undefined && arms.length > 0 && plan.differences.length > 0) {
      noteUnchecked(context)
    }
    const written = writeResult('update', instance, plan, { experiment })
    return plan.differences.length === 0
      ? { json: written.json, text: `update '${name}' in '${instance}': nothing to change` }
      : written
  },
}
