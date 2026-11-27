import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

/**
 * Write `question` to `output` and resolve to the next line typed on `input`. When the input ends
 * before an answer (end of file, Ctrl-D) it resolves to an empty line, which every question here
 * reads as no.
 */
export function ask(input: Readable, output: Writable, question: string): Promise<string> {
  return new Promise((resolve) => {
    const lines = createInterface({ input, output, terminal: false })
    lines.once('close', () => resolve(''))
    output.write(question)
    lines.once('line', (line) => {
      resolve(line)
      lines.close()
    })
  })
}

/**
 * Whether a question can be asked: only when standard input (where the answer is typed) and
 * standard error (where the question is written) are both terminals. Either one redirected, as in
 * a pipe or a CI job, means there is nobody to ask.
 */
export function hasTerminal(
  stdinIsTty: boolean | undefined,
  stderrIsTty: boolean | undefined,
): boolean {
  return stdinIsTty === true && stderrIsTty === true
}
