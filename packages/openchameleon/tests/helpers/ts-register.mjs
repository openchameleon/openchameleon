import * as nodeModule from 'node:module'
import { existsSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'

// The library source imports `./x.js`, which names a `.ts` file on disk. `registerHooks` (Node 22.15+,
// 23.5+) is synchronous and in-thread; older 22.x only has the deprecated off-thread `register`. A
// namespace import, because a named import of a missing export fails before this check can run.
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.startsWith('.') &&
        specifier.endsWith('.js') &&
        context.parentURL !== undefined
      ) {
        const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
      }
      return nextResolve(specifier, context)
    },
  })
} else {
  nodeModule.register('./ts-resolve-hooks.mjs', import.meta.url)
}
