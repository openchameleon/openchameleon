import type { Command } from './command.js'
import { applyChange, locate, writeOptions, writeResult } from './change.js'

export const swap: Command = {
  name: 'swap',
  usage: '<instance> <from> <to>',
  summary: 'stop the live experiment and make another live in one write, with no gap',
  arguments: { min: 3, max: 3 },
  async run(context) {
    const [instance, from, to] = context.args as [string, string, string]
    const { plan, result } = await applyChange(context, instance, {
      plan: (experiments) => ({
        summary: `swap '${from}' for '${to}' in '${instance}'`,
        differences: [
          {
            field: `${from}.state`,
            before: locate(experiments, instance, from).state,
            after: 'stopped',
          },
          { field: `${to}.state`, before: locate(experiments, instance, to).state, after: 'live' },
        ],
        confirm: `it stops the live experiment and makes another live: users move to '${to}' with no gap`,
      }),
      call: (handle) => handle.swapExperiment({ name: from }, { name: to }, writeOptions(context)),
    })
    return writeResult('swap', instance, plan, { from: result.from, to: result.to })
  },
}
