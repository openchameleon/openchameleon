import type { Command } from './command.js'
import { create } from './create.js'
import { explain } from './explain.js'
import { importCommand } from './import.js'
import { init } from './init.js'
import { list } from './list.js'
import { activate, archive, deactivate, remove, unarchive } from './lifecycle.js'
import { show } from './show.js'
import { swap } from './swap.js'
import { update } from './update.js'
import { validate } from './validate.js'

/**
 * Every command, in the order help lists them. A new command is one entry here. There is no
 * `delete-instance`: no command deletes a file, so removing an instance is done with the store's own
 * tool, and the word is an unknown command.
 */
export const COMMANDS: readonly Command[] = [
  init,
  list,
  show,
  explain,
  validate,
  create,
  update,
  activate,
  deactivate,
  archive,
  unarchive,
  remove,
  swap,
  importCommand,
]
