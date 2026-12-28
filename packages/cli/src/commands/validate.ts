import { OpenChameleon, ValidationError } from 'openchameleon'
import { isValidName } from 'openchameleon/adapter-kit'
import { readExperimentFile, type ExperimentFile } from '../experiment-file.js'
import { scratchStore } from '../scratch-store.js'
import { safe } from '../text.js'
import type { Command } from './command.js'

const SCRATCH_INSTANCE = 'validate'

/**
 * Run the library's create on a throwaway store. A `continueFrom` is checked against an earlier
 * experiment made from the same arms and unit, because the real earlier one lives in an
 * instance this command is not given.
 */
async function dryRun(file: ExperimentFile): Promise<void> {
  const handle = await OpenChameleon.manage(SCRATCH_INSTANCE, { storage: scratchStore() })
  const { continueFrom } = file
  if (continueFrom !== undefined) {
    if (!isValidName(continueFrom)) {
      throw new ValidationError(
        'INVALID_NAME',
        "'continueFrom' must name an experiment: 1 to 64 characters, lowercase letters, digits, '_' and '-'",
      )
    }
    await handle.createExperiment(
      { name: continueFrom, ...(file.unit === undefined ? {} : { unit: file.unit }) },
      file.control,
      file.variations,
      // Any valid split: the real one is the earlier experiment's, which the file does not hold.
      [100, ...file.variations.map(() => 0)],
    )
  }
  await handle.createExperiment(
    {
      name: file.name,
      ...(file.label === undefined ? {} : { label: file.label }),
      ...(file.unit === undefined ? {} : { unit: file.unit }),
    },
    file.control,
    file.variations,
    file.splits,
    continueFrom === undefined ? undefined : { continueFrom },
  )
}

export const validate: Command = {
  name: 'validate',
  usage: '<file>',
  summary: 'check an experiment file the way create would, writing nothing',
  arguments: { min: 1, max: 1 },
  async run({ args, io }) {
    const file = await readExperimentFile(io.cwd, args[0] as string)
    await dryRun(file)
    const notChecked = [
      'the payload shape (the instance default or its validate lives in your code)',
      ...(file.continueFrom === undefined
        ? []
        : [
            `that the arm names and unit match '${safe(file.continueFrom)}' (create compares them with the instance)`,
          ]),
    ]
    return {
      json: { ok: true, name: file.name, notChecked },
      text: [
        `ok: '${safe(file.name)}' passes every check create makes on a file`,
        ...notChecked.map((line) => `not checked: ${line}`),
      ].join('\n'),
    }
  },
}
