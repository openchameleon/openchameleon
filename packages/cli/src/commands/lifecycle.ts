import type { Experiment, JsonValue, ManagementHandle, WriteOptions } from 'openchameleon'
import type { Command } from './command.js'
import { applyChange, locate, writeResult, type Difference } from './change.js'

type Listed = Experiment<JsonValue>

/** What distinguishes one lifecycle verb from another; everything else is shared. */
interface Verb {
  readonly name: string
  readonly summary: string
  /** What the change does to the experiment, as differences worked out from its current state. */
  readonly differences: (before: Listed) => readonly Difference[]
  /** Why it needs a yes, or `null` when it does not. */
  readonly confirm: string | null
  readonly call: (handle: ManagementHandle, name: string, options: WriteOptions) => Promise<Listed>
  /** It removes the experiment's history, so there is nowhere to record who did it. */
  readonly leavesNoHistory?: boolean
}

const stateChange = (to: string) => (before: Listed) => [
  { field: 'state', before: before.state, after: to },
]

const VERBS: readonly Verb[] = [
  {
    name: 'activate',
    summary: 'make a draft or stopped experiment live',
    differences: stateChange('live'),
    confirm: 'it makes the experiment live: servers start assigning users to it',
    call: (handle, name, options) =>
      handle.activateExperiment({ name }, options) as Promise<Listed>,
  },
  {
    name: 'deactivate',
    summary: 'stop the live experiment (users get the default)',
    differences: stateChange('stopped'),
    confirm: 'it stops a live experiment: users get the default',
    call: (handle, name, options) =>
      handle.deactivateExperiment({ name }, options) as Promise<Listed>,
  },
  {
    name: 'archive',
    summary: 'archive a draft or stopped experiment',
    differences: stateChange('archived'),
    confirm: null,
    call: (handle, name, options) => handle.archiveExperiment({ name }, options) as Promise<Listed>,
  },
  {
    name: 'unarchive',
    summary: 'bring an archived experiment back as stopped',
    differences: stateChange('stopped'),
    confirm: null,
    call: (handle, name, options) =>
      handle.unarchiveExperiment({ name }, options) as Promise<Listed>,
  },
  {
    name: 'delete',
    summary: 'remove an archived experiment, history included, from its instance document',
    differences: (before) => [
      {
        field: 'experiment',
        before: {
          name: before.name,
          state: before.state,
          revision: before.revision,
          historyEntries: before.history.length,
        },
        after: null,
      },
    ],
    confirm: 'it deletes the experiment and its history from the document; this cannot be undone',
    call: (handle, name, options) => handle.deleteExperiment({ name }, options) as Promise<Listed>,
    leavesNoHistory: true,
  },
]

function lifecycleCommand(verb: Verb): Command {
  return {
    name: verb.name,
    usage: '<instance> <experiment>',
    summary: verb.summary,
    arguments: { min: 2, max: 2 },
    async run(context) {
      const [instance, name] = context.args as [string, string]
      const { plan, result } = await applyChange(context, instance, {
        plan: (experiments) => ({
          summary: `${verb.name} '${name}' in '${instance}'`,
          differences: verb.differences(locate(experiments, instance, name)),
          confirm: verb.confirm,
        }),
        call: (handle, options) => verb.call(handle, name, options),
        ...(verb.leavesNoHistory === undefined ? {} : { leavesNoHistory: verb.leavesNoHistory }),
      })
      return writeResult(verb.name, instance, plan, { experiment: result })
    },
  }
}

export const activate = lifecycleCommand(VERBS[0] as Verb)
export const deactivate = lifecycleCommand(VERBS[1] as Verb)
export const archive = lifecycleCommand(VERBS[2] as Verb)
export const unarchive = lifecycleCommand(VERBS[3] as Verb)
export const remove = lifecycleCommand(VERBS[4] as Verb)
