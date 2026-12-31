import { OpenChameleon, ValidationError } from 'openchameleon'
import type { JsonValue, ManagementHandle } from 'openchameleon'
import { isValidName } from 'openchameleon/adapter-kit'
import { namingMismatch, onServer, readDefault } from '../default-check.js'
import { readExperimentFile, type ExperimentFile } from '../experiment-file.js'
import { scratchStore } from '../scratch-store.js'
import { safe } from '../text.js'
import type { Command } from './command.js'

const SCRATCH_INSTANCE = 'validate'

/**
 * Run the library's create on a throwaway store. A `continueFrom` is checked against an earlier
 * experiment with the same arm names and unit, because the real earlier one lives in an
 * instance this command is not given; it holds no payloads of the file, which would count twice
 * against the size limits. With a default, the payloads are checked as a server does.
 */
async function dryRun(file: ExperimentFile, defaultValue?: JsonValue): Promise<void> {
  if (defaultValue === undefined) {
    const handle = await OpenChameleon.manage(SCRATCH_INSTANCE, { storage: scratchStore() })
    await createOn(handle, file, null)
    return
  }
  await onServer(SCRATCH_INSTANCE, { default: defaultValue }, (instance) =>
    namingMismatch(
      [file.control, ...file.variations],
      defaultValue,
      createOn(instance, file, defaultValue),
    ),
  )
}

async function createOn(
  handle: ManagementHandle,
  file: ExperimentFile,
  standInData: JsonValue,
): Promise<void> {
  const { continueFrom } = file
  if (continueFrom !== undefined) {
    if (!isValidName(continueFrom)) {
      throw new ValidationError(
        'INVALID_NAME',
        "'continueFrom' must name an experiment: 1 to 64 characters, lowercase letters, digits, '_' and '-'",
      )
    }
    // An earlier experiment has at least two arms, so no variations cannot match it. Said here,
    // because the stand-in below would be refused for its split table.
    if (file.variations.length === 0) {
      throw new ValidationError(
        'CONTINUE_FROM_MISMATCH',
        "the arm names must match the earlier experiment exactly, or users would move: 'variations' is empty",
      )
    }
    await handle.createExperiment(
      { name: continueFrom, ...(file.unit === undefined ? {} : { unit: file.unit }) },
      { name: file.control.name, data: standInData },
      file.variations.map((arm) => ({ name: arm.name, data: standInData })),
      // Any valid split: the real one is the earlier experiment's, which the file does not hold.
      [100, ...file.variations.map(() => 0)],
    )
  }
  await handle.createExperiment(
    {
      name: file.name,
      ...(file.label === undefined ? {} : { label: file.label }),
      ...(file.notes === undefined ? {} : { notes: file.notes }),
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
  async run({ args, flags, io }) {
    const file = await readExperimentFile(io.cwd, args[0] as string)
    const defaultValue = await readDefault(io.cwd, flags.default)
    await dryRun(file, defaultValue)
    const notChecked = [
      ...(defaultValue === undefined
        ? ['the payload shape (the instance default or its validate lives in your code)']
        : []),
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
