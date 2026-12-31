import type { ManagementHandle, WriteOptions } from 'openchameleon'
import { readDefault } from '../default-check.js'
import { UsageError } from '../errors.js'
import { readExperimentFile } from '../experiment-file.js'
import type { Command } from './command.js'
import {
  noteUnchecked,
  noteUnnamed,
  rehearse,
  snapshotOf,
  writeOptions,
  writeResult,
  type Plan,
} from './change.js'

export const create: Command = {
  name: 'create',
  usage: '<instance> <file>',
  summary: 'create a draft experiment from a JSON file (see validate to check the file first)',
  arguments: { min: 2, max: 2 },
  async run(context) {
    const [instance, path] = context.args as [string, string]
    const file = await readExperimentFile(context.io.cwd, path)
    if (file.notes !== undefined && context.flags.notes !== undefined) {
      throw new UsageError('give the notes in the file or with --note, not both')
    }
    const notes = context.flags.notes ?? file.notes
    const defaultValue = await readDefault(context.io.cwd, context.flags.default)
    const snapshot = await snapshotOf(context, instance)
    const call = (handle: ManagementHandle, options: WriteOptions) =>
      handle.createExperiment(
        {
          name: file.name,
          ...(file.label === undefined ? {} : { label: file.label }),
          ...(notes === undefined ? {} : { notes }),
          ...(file.unit === undefined ? {} : { unit: file.unit }),
        },
        file.control,
        file.variations,
        file.splits,
        {
          ...options,
          ...(file.continueFrom === undefined ? {} : { continueFrom: file.continueFrom }),
        },
      )
    if (defaultValue !== undefined) {
      const check = { defaultValue, arms: [file.control, ...file.variations] }
      await rehearse(context, snapshot, instance, { call, check })
    }
    const created = await call(snapshot.handle, writeOptions(context, snapshot.version))
    noteUnnamed(context)
    if (defaultValue === undefined) noteUnchecked(context)
    // A new experiment is a draft: it affects nobody until it is activated, so it asks for no yes.
    const plan: Plan = {
      summary: `create '${file.name}' in '${instance}'`,
      differences: [
        {
          field: 'experiment',
          before: null,
          after: {
            name: created.name,
            state: created.state,
            splits: created.splits,
            arms: [created.control.name, ...created.variations.map((arm) => arm.name)],
            ...(created.continueFrom === undefined ? {} : { continueFrom: created.continueFrom }),
          },
        },
      ],
      confirm: null,
    }
    return writeResult('create', instance, plan, { experiment: created })
  },
}
