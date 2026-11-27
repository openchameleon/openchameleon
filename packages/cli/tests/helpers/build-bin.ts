import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'tsup'

const root = fileURLToPath(new URL('../../', import.meta.url))

/**
 * Bundle the executable and everything it imports (the library and the S3 adapter from their source,
 * through the paths the tsconfig maps) into one file in a fresh folder, so a test can run it with
 * `node` before anything is built. Returns the path of that file.
 */
export async function buildBin(): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), 'openchameleon-bin-'))
  await build({
    config: false,
    silent: true,
    entry: { bin: join(root, 'src/bin.ts') },
    outDir,
    format: ['cjs'],
    platform: 'node',
    target: 'node22',
    tsconfig: join(root, 'tsconfig.json'),
    noExternal: [/.*/],
    dts: false,
    clean: false,
    sourcemap: false,
  })
  return join(outDir, 'bin.cjs')
}
