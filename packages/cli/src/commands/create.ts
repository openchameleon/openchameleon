import { readDefault } from '../default-check.js'
import { readExperimentFile } from '../experiment-file.js'
import type { Command } from './command.js'
import {
  noteUnchecked,
  noteUnnamed,
  snapshotOf,
  writeOptions,
  writeResult,
  type Plan,
} from './change.js'
import { dryRun } from './validate.js'

export const create: Command = {
  name: 'create',
  usage: '<instance> <file>',
  summary: 'create a draft experiment from a JSON file (see validate to check the file first)',
  arguments: { min: 2, max: 2 },
  async run(context) {
    const [instance, path] = context.args as [string, string]
    const file = await readExperimentFile(context.io.cwd, path)
    const defaultValue = await readDefault(context.io.cwd, context.flags.default)
    if (defaultValue !== undefined) await dryRun(file, defaultValue)
    const { handle, version } = await snapshotOf(context, instance)
    const created = await handle.createExperiment(
      {
        name: file.name,
        ...(file.label === undefined ? {} : { label: file.label }),
        ...(file.unit === undefined ? {} : { unit: file.unit }),
      },
      file.control,
      file.variations,
      file.splits,
      {
        ...writeOptions(context, version),
        ...(file.continueFrom === undefined ? {} : { continueFrom: file.continueFrom }),
      },
    )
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
