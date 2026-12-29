#!/usr/bin/env node
// The TypeScript examples in the public READMEs compile, the way a consumer would compile them.
//
// Every fenced `ts` or `typescript` block of the files named in DOCS (the root README, each package's README,
// and EXTRA_DOCS, where the usage guide goes) is written to a temporary project whose node_modules links the
// built workspace packages by name, then type-checked with `tsc --noEmit` under module and moduleResolution
// `node16` and `nodenext`, once as an ESM consumer ("type": "module") and once as a CommonJS consumer
// ("type": "commonjs"). That is four runs, over the built `dist` output, so run it after `pnpm build`.
//
// A block that is deliberately not a complete example carries the marker `no-check` on its fence line
// (```ts no-check); the skipped blocks are counted and listed. In the CommonJS runs, the errors that only say
// the block uses top-level `await` or `import.meta` are ignored, because a CommonJS file cannot, and the same
// block is still checked as ESM.
//
// Output: one line per failing block (file, the line of the first error, the configuration, the first compiler
// error), then a summary; FAILED and exit 1 on any failure, OK and exit 0 otherwise. Built-in probes (good,
// bad and consumer-specific blocks against a stub package) are compiled on every run, so a weakened check
// fails itself.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

// The documents whose examples are checked. Add a document here, one line.
const EXTRA_DOCS = [
  'guide/usage.md',
  'guide/start-and-deploy.md',
  'guide/send-exposures.md',
  'guide/trustworthy-results.md',
  'guide/migrating-from-aws-chameleon.md',
  'packages/openchameleon/src/storage/README.md',
  'packages/s3/src/README.md',
]
const MARKER = 'no-check'
// The fence languages that are TypeScript, with the file extension each is checked as. Any other fence whose
// language starts with "ts" fails the check, so a block is never ignored by a spelling.
const LANGUAGES = { ts: 'ts', typescript: 'ts', tsx: 'tsx', mts: 'mts', cts: 'cts' }
const CONFIGS = [
  { mode: 'esm', resolution: 'node16' },
  { mode: 'esm', resolution: 'nodenext' },
  { mode: 'cjs', resolution: 'node16' },
  { mode: 'cjs', resolution: 'nodenext' },
]
// TS1378 top-level await, TS1309 await outside an async function in a CommonJS file, TS1343 import.meta.
const CJS_SYNTAX_ONLY = new Set([1378, 1309, 1343])

/** The `ts` blocks of a Markdown text: {line (first code line), code, skipped}. */
export function extractBlocks(markdown) {
  const blocks = []
  const lines = markdown.split(/\r?\n/)
  let open = null
  lines.forEach((raw, index) => {
    const quoted = /^\s*>/.test(raw)
    const text = quoted ? raw.replace(/^(\s*>)+ ?/, '') : raw
    const fence = /^\s*(`{3,}|~{3,})\s*(.*)$/.exec(text)
    if (!open) {
      if (!fence) return
      const info = fence[2].trim()
      const lang = /^[^\s{,]*/.exec(info)[0].toLowerCase()
      open = {
        char: fence[1][0],
        length: fence[1].length,
        lang,
        quoted,
        skipped: info
          .split(/[\s,{}]+/)
          .slice(1)
          .includes(MARKER),
        fenceLine: index + 1,
        line: index + 2,
        code: [],
      }
    } else if (
      quoted === open.quoted &&
      fence &&
      fence[1][0] === open.char &&
      fence[1].length >= open.length &&
      fence[2].trim() === ''
    ) {
      if (LANGUAGES[open.lang]) {
        blocks.push({
          line: open.line,
          code: open.code.join('\n') + '\n',
          skipped: open.skipped,
          ext: LANGUAGES[open.lang],
        })
      } else if (open.lang.startsWith('ts')) {
        blocks.push({ line: open.fenceLine, unknown: open.lang })
      }
      open = null
    } else {
      open.code.push(open.quoted ? text : raw)
    }
  })
  if (open) throw new Error(`the code fence opened at line ${open.fenceLine} is never closed`)
  return blocks
}

/** Compiler diagnostics `file(line,col): error TSnnnn: message`, as {file, line, code, message}. */
export function parseDiagnostics(output) {
  const found = []
  for (const text of output.split('\n')) {
    const match = /^(.+?)\((\d+),\d+\): error TS(\d+): (.*)$/.exec(text)
    if (match)
      found.push({
        file: match[1],
        line: Number(match[2]),
        code: Number(match[3]),
        message: match[4],
      })
  }
  return found
}

function workspacePackages() {
  const dir = join(ROOT, 'packages')
  return readdirSync(dir)
    .filter((n) => existsSync(join(dir, n, 'package.json')))
    .map((n) => {
      const manifest = JSON.parse(readFileSync(join(dir, n, 'package.json'), 'utf8'))
      return {
        dir: join(dir, n),
        name: manifest.name,
        dependencies: Object.keys(manifest.dependencies ?? {}),
      }
    })
}

function docFiles() {
  const dir = join(ROOT, 'packages')
  const packageReadmes = readdirSync(dir)
    .map((n) => `packages/${n}/README.md`)
    .filter((p) => existsSync(join(ROOT, p)))
  return ['README.md', ...packageReadmes, ...EXTRA_DOCS]
}

function link(target, path) {
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path, 'dir')
}

const STUB_TYPES = 'export declare function stubDouble(n: number): number\n'
function writeStub(nodeModules) {
  const dir = join(nodeModules, 'stub-esm-only')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'stub-esm-only',
      version: '1.0.0',
      type: 'module',
      exports: { '.': { types: './index.d.ts', import: './index.js' } },
    }),
  )
  writeFileSync(join(dir, 'index.d.ts'), STUB_TYPES)
  writeFileSync(join(dir, 'index.js'), 'export const stubDouble = (n) => n * 2\n')
}

/**
 * Type-checks every block in every configuration. `blocks` is [{id, code}];
 * returns Map id -> Map "mode/resolution" -> first diagnostic or null.
 */
function compile(blocks, tsc) {
  const work = mkdtempSync(join(tmpdir(), 'oc-examples-'))
  try {
    const results = new Map(blocks.map((b) => [b.id, new Map()]))
    for (const config of CONFIGS) {
      const project = join(work, config.mode)
      const nodeModules = join(project, 'node_modules')
      if (!existsSync(nodeModules)) {
        for (const pkg of workspacePackages())
          link(pkg.dir, join(nodeModules, ...pkg.name.split('/')))
        link(join(ROOT, 'node_modules', '@types', 'node'), join(nodeModules, '@types', 'node'))
        // what a flat install of the packages would also put at the consumer's top level: their dependencies
        for (const pkg of workspacePackages()) {
          for (const dependency of pkg.dependencies) {
            const installed = join(pkg.dir, 'node_modules', ...dependency.split('/'))
            const target = join(nodeModules, ...dependency.split('/'))
            if (existsSync(installed) && !existsSync(target)) link(realpathSync(installed), target)
          }
        }
        writeStub(nodeModules)
        writeFileSync(
          join(project, 'package.json'),
          JSON.stringify({ type: config.mode === 'esm' ? 'module' : 'commonjs' }),
        )
      }
      for (const block of blocks) {
        const hasModuleSyntax = /^\s*(import|export)\b/m.test(block.code)
        writeFileSync(
          join(project, `${block.id}.${block.ext ?? 'ts'}`),
          hasModuleSyntax ? block.code : `${block.code}export {}\n`,
        )
      }
      writeFileSync(
        join(project, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            module: config.resolution,
            moduleResolution: config.resolution,
            target: 'es2022',
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: ['node'],
          },
          include: ['*.ts', '*.tsx', '*.mts', '*.cts'],
        }),
      )
      let output = ''
      try {
        execFileSync(process.execPath, [tsc, '-p', project, '--pretty', 'false'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        output = `${error.stdout ?? ''}${error.stderr ?? ''}`
        if (parseDiagnostics(output).length === 0)
          throw new Error(`tsc failed without a diagnostic: ${output.slice(0, 300)}`, {
            cause: error,
          })
      }
      const key = `${config.mode}/${config.resolution}`
      for (const block of blocks) results.get(block.id).set(key, null)
      for (const d of parseDiagnostics(output)) {
        if (config.mode === 'cjs' && CJS_SYNTAX_ONLY.has(d.code)) continue
        const id = d.file.replace(/^.*[\\/]/, '').replace(/\.[cm]?tsx?$/, '')
        if (results.has(id) && results.get(id).get(key) === null) results.get(id).set(key, d)
      }
    }
    return results
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Each probe: a block, the configurations that must fail and the ones that must pass.
const ALL = CONFIGS.map((c) => `${c.mode}/${c.resolution}`)
const PROBES = [
  {
    name: 'a correct block passes everywhere',
    code: "import { stubDouble } from 'stub-esm-only'\nstubDouble(2)\n",
    fails: [],
    passes: ['esm/node16', 'esm/nodenext'],
  },
  {
    name: 'a wrong argument type fails everywhere',
    code: "import { stubDouble } from 'stub-esm-only'\nstubDouble('two')\n",
    fails: ALL,
    passes: [],
  },
  {
    name: 'an ESM-only package imported by a CommonJS consumer fails under node16',
    code: "import { stubDouble } from 'stub-esm-only'\nstubDouble(2)\n",
    fails: ['cjs/node16'],
    passes: ['esm/node16', 'esm/nodenext'],
  },
  {
    name: 'top-level await passes (checked as ESM only)',
    code: 'const n = await Promise.resolve(1)\nn.toFixed()\n',
    fails: [],
    passes: ALL,
  },
  {
    name: 'a tsx block is checked as TypeScript: a type error fails everywhere',
    code: "const a: number = 'x'\n",
    ext: 'tsx',
    fails: ALL,
    passes: [],
  },
  {
    name: 'a correct mts block passes',
    code: 'const a: number = 1\n',
    ext: 'mts',
    fails: [],
    passes: ALL,
  },
  {
    name: 'a block with no import is still a module',
    code: 'const a = 1\na.toFixed()\n',
    fails: [],
    passes: ALL,
  },
  {
    name: 'a wrong member type fails after top-level await',
    code: 'const n = await Promise.resolve(1)\nn.nope()\n',
    fails: ['esm/node16', 'esm/nodenext'],
    passes: [],
  },
]
const EXTRACT_PROBES = [
  [
    'ts and typescript blocks are found, with the line of the first code line',
    '# t\n\n```ts\na()\n```\n\n```typescript\nb()\n```\n',
    [
      [4, false],
      [8, false],
    ],
  ],
  ['other languages are ignored', '```js\nx\n```\n```bash\ny\n```\n```\nz\n```\n', []],
  ['the marker skips a block and is counted', '```ts no-check\nbroken(\n```\n', [[2, true]]],
  ['tilde fences and indented fences count', '- item\n  ~~~ts\n  a()\n  ~~~\n', [[3, false]]],
  [
    'a longer fence is closed only by an equal or longer one',
    '````ts\n```\nnested\n```\n````\n',
    [[2, false]],
  ],
  [
    'tsx, mts and cts blocks are found',
    '```tsx\na\n```\n```mts\nb\n```\n```cts\nc\n```\n',
    [
      [2, false],
      [5, false],
      [8, false],
    ],
  ],
  [
    'the language stops at a space, brace or comma',
    '```ts{1,2}\na\n```\n```ts,no-check\nb\n```\n```ts {3} no-check\nc\n```\n',
    [
      [2, false],
      [5, true],
      [8, true],
    ],
  ],
  ['a fence inside a blockquote is read', '> ```ts\n> a()\n> ```\n', [[2, false]]],
  ['CRLF line endings are read', '```ts\r\na()\r\n```\r\n', [[2, false]]],
  [
    'a fence language that only starts with ts is reported',
    '```tsv\nx\n```\n```ts-node\ny\n```\n',
    [
      [1, 'unknown:tsv'],
      [4, 'unknown:ts-node'],
    ],
  ],
  ['a language that merely contains ts is ignored', '```json\nx\n```\n```text\ny\n```\n', []],
]
const UNCLOSED_PROBES = [
  ['an unclosed fence', '```ts\na()\n'],
  ['a quoted fence closed by an unquoted one', '> ```ts\n> a()\n```\n'],
  ['an unquoted fence closed by a quoted one', '```ts\na()\n> ```\n'],
]

/** Is this module the script node was started with? Follows symlinks and reads %20-style paths as paths. */
export function isMain(metaUrl, argv1) {
  if (!argv1) return false
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href
  } catch {
    return false
  }
}

/** Probe: a symlink to this script under a folder with a space is main; an unrelated file is not. */
function isMainProbeOk() {
  const dir = mkdtempSync(join(tmpdir(), 'oc main probe '))
  try {
    const link = join(dir, 'linked script.mjs')
    const other = join(dir, 'other.mjs')
    symlinkSync(fileURLToPath(import.meta.url), link)
    writeFileSync(other, '')
    return isMain(import.meta.url, link) && !isMain(import.meta.url, other)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runProbes(tsc) {
  let ok = isMainProbeOk()
  if (!ok)
    console.log(
      'probe misread: the script is not recognised as main through a symlink in a spaced path',
    )
  for (const [name, markdown, expected] of EXTRACT_PROBES) {
    const got = extractBlocks(markdown).map((b) => [
      b.line,
      b.unknown ? `unknown:${b.unknown}` : b.skipped,
    ])
    if (JSON.stringify(got) !== JSON.stringify(expected)) {
      console.log(`probe misread: ${name}`)
      ok = false
    }
  }
  for (const [name, markdown] of UNCLOSED_PROBES) {
    try {
      extractBlocks(markdown)
      console.log(`probe misread: ${name} is an error`)
      ok = false
    } catch {
      // expected
    }
  }
  const results = compile(
    PROBES.map((p, i) => ({ id: `probe${i}`, code: p.code, ext: p.ext })),
    tsc,
  )
  PROBES.forEach((probe, i) => {
    const got = results.get(`probe${i}`)
    const wrong = [
      ...probe.fails.filter((k) => got.get(k) === null),
      ...probe.passes.filter((k) => got.get(k) !== null),
    ]
    if (wrong.length) {
      console.log(`probe misread: ${probe.name} (${wrong.join(', ')})`)
      ok = false
    }
  })
  return ok
}

function main() {
  const tsc = createRequire(join(ROOT, 'package.json')).resolve('typescript/bin/tsc')
  if (!runProbes(tsc)) {
    console.log('examples: FAILED (the rule no longer reads its own examples)')
    return 1
  }
  const blocks = []
  for (const file of docFiles()) {
    if (!existsSync(join(ROOT, file))) {
      console.log(`${file}: listed but missing`)
      console.log('examples: FAILED (scope error)')
      return 1
    }
    let found
    try {
      found = extractBlocks(readFileSync(join(ROOT, file), 'utf8'))
    } catch (error) {
      console.log(`${file}: ${error.message}`)
      console.log('examples: FAILED (a document could not be read)')
      return 1
    }
    for (const block of found) blocks.push({ ...block, file, id: `b${blocks.length}` })
  }
  let failures = 0
  for (const b of blocks.filter((b) => b.unknown)) {
    failures += 1
    console.log(
      `${b.file}:${b.line}: unrecognised TypeScript fence "${b.unknown}" (use ts, tsx, mts, cts or typescript)`,
    )
  }
  const checked = blocks.filter((b) => !b.skipped && !b.unknown)
  const skipped = blocks.filter((b) => b.skipped)
  for (const b of skipped) console.log(`skipped (${MARKER}): ${b.file}:${b.line}`)
  if (checked.length === 0) {
    console.log('examples: FAILED (scope error: no ts block found to check)')
    return 1
  }
  const results = compile(checked, tsc)
  for (const b of checked) {
    const failed = [...results.get(b.id)].find(([, d]) => d)
    if (!failed) continue
    const [key, d] = failed
    failures += 1
    console.log(
      `${b.file}:${b.line + d.line - 1}: block starting at line ${b.line} fails as ${key}: TS${d.code} ${d.message}`,
    )
  }
  const summary = `${checked.length} blocks in ${new Set(blocks.map((b) => b.file)).size} files, ${CONFIGS.length} configurations each, ${skipped.length} skipped`
  if (failures) {
    console.log(`examples: ${failures} of ${summary}. FAILED`)
    return 1
  }
  console.log(`examples: ${summary}. OK`)
  return 0
}

if (isMain(import.meta.url, process.argv[1])) process.exit(main())
