// Module resolve hook for child processes that run the library's TypeScript source directly:
// the source imports `./x.js`, which names a `.ts` file on disk.
import { existsSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL !== undefined) {
    const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
  }
  return nextResolve(specifier, context)
}
