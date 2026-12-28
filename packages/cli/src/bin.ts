#!/usr/bin/env node
import { ask, hasTerminal } from './prompt.js'
import { run } from './run.js'

// Questions go to standard error, so standard output stays the result alone; with no terminal on both
// ends there is no way to ask, and a command that needs a yes refuses.
const terminal = hasTerminal(process.stdin.isTTY, process.stderr.isTTY)

void run(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: process.cwd(),
  env: process.env,
  ...(terminal
    ? { prompt: (question: string) => ask(process.stdin, process.stderr, question) }
    : {}),
}).then((code) => {
  process.exitCode = code
})
