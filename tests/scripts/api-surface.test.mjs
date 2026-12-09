/**
 * The public-signature gate (`scripts/api-surface.cjs`), run on a throwaway git repository holding fixture
 * packages: a manifest, declaration files standing in for a build, and a committed snapshot. Nothing here needs
 * `packages/*\/dist`, so it runs before the build in `pnpm check`. The gate itself, against the real built
 * declarations, is the `api:surface:check` step after the build.
 */
import { test, describe, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT = join(ROOT, 'scripts', 'api-surface.cjs')
const tool = createRequire(import.meta.url)(SCRIPT)

const NEW_MSG = 'a new public entry; add a reason row'
const REFERENCED_MSG =
  'a public signature names a type no entry exports: export it, or add a reason row'
const REQUIRED_MSG = 'a required member added to an existing interface'

const MAIN = `export declare function keep(a: string): string;
export declare function drop(a: number): number;
export declare function widen(a: string): void;
export declare const fixed: 'x';
export interface Shape {
  /** a comment inside */
  a: string; // trailing
  b: number;
}
export declare class Thing /* header comment */ extends Base {
  get size(): number;
}
declare class Base {}
export type Opts = { a: string };
`
const EXTRA = `export declare function extra(x: boolean): void;\n`

let repo = ''
let base = ''
const put = (rel, text) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), text)
}
const git = (...args) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const commit = () => {
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x')
}
const run = (...args) => {
  const r = spawnSync('node', [SCRIPT, ...args, '--root', repo], { encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}
const snapshot = () => JSON.parse(readFileSync(join(repo, 'api-surface/surface.json'), 'utf8'))
const withMain = (edit) => put('packages/a/dist/index.d.ts', edit(MAIN))
const allow = (...rows) => put('api-surface/allowed.json', JSON.stringify(rows))

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'api-surface-test-'))
  git('init', '-q')
  git('config', 'maintenance.auto', 'false')
  put(
    'packages/a/package.json',
    JSON.stringify({
      name: '@fx/a',
      exports: {
        '.': { import: { types: './dist/index.d.ts', default: './dist/index.js' } },
        './extra': { types: './dist/extra.d.ts', default: './dist/extra.js' },
        './package.json': './package.json',
      },
    }),
  )
  put('packages/a/dist/index.d.ts', MAIN)
  put('packages/a/dist/extra.d.ts', EXTRA)
  put('api-surface/allowed.json', '[]\n')
  assert.equal(run('--write').status, 0)
  commit()
  base = git('rev-parse', 'HEAD').trim()
})
beforeEach(() => {
  git('reset', '-q', '--hard', base)
  git('clean', '-q', '-f', '-d')
})
after(() => rmSync(repo, { recursive: true, force: true }))

describe('the snapshot (--write and --check)', () => {
  test('writes every entry point, a subpath included, with comments stripped, and --check passes', () => {
    const { entries } = snapshot()
    assert.equal(entries['@fx/a keep'], 'function keep(a: string): string;')
    assert.equal(entries['@fx/a/extra extra'], 'function extra(x: boolean): void;')
    assert.equal(entries['@fx/a Shape.a'], 'a: string;')
    assert.equal(entries['@fx/a Thing'], 'class Thing extends Base')
    assert.doesNotMatch(JSON.stringify(entries), /comment|trailing/)
    const r = run('--check')
    assert.equal(r.status, 0)
    assert.match(r.out, /is the committed snapshot/)
  })

  test('--check fails an addition, naming it with the new text', () => {
    withMain((s) => `${s}export declare function fresh(): void;\n`)
    const r = run('--check')
    assert.equal(r.status, 1)
    assert.match(r.err, /added: +@fx\/a fresh\n\s+now: function fresh\(\): void;/)
    assert.doesNotMatch(r.err, /removed:/)
  })

  test('--check fails a removal and a change, with was and now the right way round', () => {
    withMain((s) =>
      s
        .replace('export declare function drop(a: number): number;\n', '')
        .replace('widen(a: string)', 'widen(a: string | null)'),
    )
    const r = run('--check')
    assert.equal(r.status, 1)
    assert.match(r.err, /removed: +@fx\/a drop\n\s+was: function drop\(a: number\): number;/)
    assert.match(
      r.err,
      /changed: +@fx\/a widen\n\s+was: function widen\(a: string\): void;\n\s+now: function widen\(a: string \| null\): void;/,
    )
  })

  test('fails closed on an exports entry whose types it cannot resolve, and on an unbuilt declaration', () => {
    put(
      'packages/a/package.json',
      JSON.stringify({ name: '@fx/a', exports: { '.': { default: './dist/index.js' } } }),
    )
    let r = run('--check')
    assert.notEqual(r.status, 0)
    assert.match(r.err, /@fx\/a exports "\."/)
    git('checkout', '-q', '--', '.')
    rmSync(join(repo, 'packages/a/dist/extra.d.ts'))
    r = run('--check')
    assert.notEqual(r.status, 0)
    assert.match(r.err, /pnpm build/)
  })

  test('--check names a required-member mark the committed snapshot has wrong', () => {
    const file = join(repo, 'api-surface/surface.json')
    const committed = readFileSync(file, 'utf8')
    const parsed = JSON.parse(committed)
    assert.equal(parsed.required['@fx/a Shape.a'], '@fx/a Shape')
    delete parsed.required['@fx/a Shape.a']
    writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n')
    const r = run('--check')
    assert.equal(r.status, 1)
    assert.match(r.err, /required, not recorded: @fx\/a Shape\.a/)
  })

  test('signatures, not just names: overloads and accessors are separate lines, a private member is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'api-surface-unit-'))
    try {
      writeFileSync(
        join(dir, 'index.d.ts'),
        `export declare class Box { private secret; constructor(a: string); constructor(a: number);
           get value(): string; set value(v: string); put(x: string): void; put(x: string, y: number): void }
         export declare function pick(a: string): string;
         export declare function pick(a: number): number;`,
      )
      const s = tool.buildSurface([{ specifier: 'fx', dts: join(dir, 'index.d.ts') }])
      assert.equal(s['fx Box.constructor #2'], 'constructor(a: number);')
      assert.equal(s['fx Box.value'], 'get value(): string;')
      assert.equal(s['fx Box.value #2'], 'set value(v: string);')
      assert.equal(s['fx Box.put #2'], 'put(x: string, y: number): void;')
      assert.equal(s['fx pick #2'], 'function pick(a: number): number;')
      assert.equal(s['fx Box.secret'], undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('--against', () => {
  const breakIt = () => {
    withMain((s) => s.replace('export declare function drop(a: number): number;\n', ''))
    run('--write')
  }

  test('passes with no change', () => {
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 0)
    assert.match(r.out, /no entry is removed, changed or added against HEAD without a reason row/)
  })

  test('fails a removal, a change and an addition, each named as what it is', () => {
    withMain(
      (s) =>
        `${s.replace('export declare function drop(a: number): number;\n', '').replace('widen(a: string)', 'widen(a: number)')}export declare function fresh(): void;\n`,
    )
    run('--write')
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /removed: @fx\/a drop\n\s+was: function drop\(a: number\): number;/)
    assert.match(
      r.err,
      /changed: @fx\/a widen\n\s+was: function widen\(a: string\): void;\n\s+now: function widen\(a: number\): void;/,
    )
    assert.ok(r.err.includes(`added: @fx/a fresh\n    ${NEW_MSG}`))
  })

  test('fails an addition without a row, and passes it with one', () => {
    withMain((s) => `${s}export declare function fresh(): void;\n`)
    run('--write')
    let r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.ok(
      r.err.includes(`added: @fx/a fresh\n    ${NEW_MSG}\n    now: function fresh(): void;`),
    )
    assert.match(r.err, /A removed, changed or added entry is a public-contract change/)
    allow({ entry: '@fx/a fresh', reason: 'agreed' })
    r = run('--against', 'HEAD')
    assert.equal(r.status, 0, r.err)
  })

  test('a row excuses a removal; a row with no reason excuses nothing and is itself refused', () => {
    breakIt()
    allow({ entry: '@fx/a drop', reason: 'replaced' })
    assert.equal(run('--against', 'HEAD').status, 0)
    allow({ entry: '@fx/a drop', reason: ' ' })
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /has no reason/)
    assert.match(r.err, /removed: @fx\/a drop/)
  })

  test('a stale row the base already has excuses nothing; a fresh reason for the same entry does', () => {
    allow({ entry: '@fx/a drop', reason: 'earlier change' })
    commit()
    breakIt()
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /removed: @fx\/a drop/)
    assert.match(r.err, /a row the base already has excuses nothing/)
    allow({ entry: '@fx/a drop', reason: 'replaced' })
    assert.equal(run('--against', 'HEAD').status, 0)
  })

  test('a prefix row covers a new type and its members; a too-wide prefix is refused and excuses nothing', () => {
    withMain((s) => `${s}export interface Fresh { r: string; m(): void }\n`)
    run('--write')
    allow({ entry: '@fx/a Fresh*', reason: 'new type' })
    assert.equal(run('--against', 'HEAD').status, 0)
    for (const entry of ['*', '@fx/a *', '@fx/a (*']) {
      allow({ entry, reason: 'wide' })
      const r = run('--against', 'HEAD')
      assert.equal(r.status, 1, entry)
      assert.match(r.err, /too wide/, entry)
      assert.ok(r.err.includes(`added: @fx/a Fresh.r\n    ${NEW_MSG}`), entry)
    }
  })

  test('a prefix stops where a name ends: it excuses nothing of a longer name that starts with it', () => {
    withMain((s) => `${s}export interface ShapeOptions { x: number }\n`)
    run('--write')
    commit()
    withMain(
      (s) =>
        `${s.replace('  b: number;\n}', '  b: number;\n  c?: string;\n}')}export interface ShapeOptions { x: string }\n`,
    )
    run('--write')
    allow({ entry: '@fx/a Shape*', reason: 'Shape gains c' })
    let r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /changed: @fx\/a ShapeOptions\.x/)
    assert.doesNotMatch(r.err, /@fx\/a Shape\.c/)
    allow(
      { entry: '@fx/a Shape*', reason: 'Shape gains c' },
      { entry: '@fx/a ShapeOptions*', reason: 'x takes a string' },
    )
    r = run('--against', 'HEAD')
    assert.equal(r.status, 0, r.err)
  })

  test('a new referenced key needs a row: a signature that starts naming a type no entry exports', () => {
    put('packages/a/dist/hidden.d.ts', 'export interface Hidden { x: string }\n')
    withMain(
      (s) =>
        `${s.replace('keep(a: string)', 'keep(a: string | Hidden)')}import type { Hidden } from './hidden';\n`,
    )
    run('--write')
    assert.equal(snapshot().entries['@fx/a (referenced) Hidden.x'], 'x: string;')
    allow({ entry: '@fx/a keep', reason: 'takes a Hidden too' })
    let r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.ok(r.err.includes(`added: @fx/a (referenced) Hidden\n    ${REFERENCED_MSG}`))
    allow(
      { entry: '@fx/a keep', reason: 'takes a Hidden too' },
      { entry: '@fx/a (referenced) Hidden*', reason: 'callers name it' },
    )
    r = run('--against', 'HEAD')
    assert.equal(r.status, 0, r.err)
  })

  test('with no snapshot at the ref it passes with a note; a ref that is not a commit fails', () => {
    git('rm', '-q', '-r', '--cached', 'api-surface')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'no snapshot')
    const none = run('--against', 'HEAD')
    assert.equal(none.status, 0)
    assert.match(none.out, /has no api-surface\/surface\.json yet/)
    const bad = run('--against', 'no-such-ref')
    assert.equal(bad.status, 1)
    assert.match(bad.err, /not a commit/)
  })

  test('reads committed files only: it needs no TypeScript', () => {
    const block = join(repo, 'block.cjs')
    writeFileSync(
      block,
      `const M = require('node:module'); const load = M._load;
       M._load = function (r, ...a) { if (r === 'typescript') throw new Error('typescript was loaded'); return load.call(this, r, ...a); };`,
    )
    const r = spawnSync('node', [SCRIPT, '--against', 'HEAD', '--root', repo], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: `--require=${block}` },
    })
    assert.equal(r.status, 0, r.stderr)
  })
})

describe('a member added to an existing type', () => {
  const addToShape = (extra) => {
    withMain((s) => s.replace('  b: number;\n}', `  b: number;\n  ${extra}\n}`))
    assert.equal(run('--write').status, 0)
    return run('--against', 'HEAD')
  }

  for (const [what, member, key] of [
    ['a required property', 'c: string;', '@fx/a Shape.c'],
    ['a required method', 'run(x: number): void;', '@fx/a Shape.run'],
    ['an index signature', '[k: string]: unknown;', '@fx/a Shape.[index:string]'],
    ['a call signature', '(n: number): string;', '@fx/a Shape.[call]'],
  ]) {
    test(`fails ${what} with the required-member message`, () => {
      const r = addToShape(member)
      assert.equal(r.status, 1)
      assert.ok(r.err.includes(REQUIRED_MSG))
      assert.ok(r.err.includes(`added: ${key}`))
    })
  }

  test('an optional member is a new entry, not a required one, and a row excuses it', () => {
    let r = addToShape('c?: string;')
    assert.equal(r.status, 1)
    assert.ok(r.err.includes(`added: @fx/a Shape.c\n    ${NEW_MSG}`))
    assert.ok(!r.err.includes(REQUIRED_MSG))
    allow({ entry: '@fx/a Shape.c', reason: 'agreed' })
    r = run('--against', 'HEAD')
    assert.equal(r.status, 0, r.err)
  })

  test('a required member of an existing object type alias names its parent', () => {
    withMain((s) => s.replace('{ a: string }', '{ a: string; b: number }'))
    run('--write')
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.ok(r.err.includes(`added: @fx/a Opts.b\n    ${REQUIRED_MSG} (@fx/a Opts)`))
  })

  test('a required member of a new interface binds no existing implementer', () => {
    withMain((s) => `${s}export interface Fresh { r: string; m(): void }\n`)
    run('--write')
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.ok(r.err.includes(`added: @fx/a Fresh.r\n    ${NEW_MSG}`))
    assert.ok(!r.err.includes(REQUIRED_MSG))
  })

  test('a required member of an existing referenced interface is caught too', () => {
    put(
      'packages/a/dist/index.d.ts',
      'export interface Pub { h: Deps }\ninterface Deps { a?: number }\nexport {};\n',
    )
    run('--write')
    commit()
    put(
      'packages/a/dist/index.d.ts',
      'export interface Pub { h: Deps }\ninterface Deps { a?: number; need: string }\nexport {};\n',
    )
    run('--write')
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /added: @fx\/a \(referenced\) Deps\.need/)
    assert.ok(r.err.includes(REQUIRED_MSG))
  })
})

describe('the constructor a class inherits', () => {
  test('is recorded as the base declares it, and a changed base constructor reads as a change of the subclass', () => {
    put(
      'packages/a/dist/index.d.ts',
      'export declare class Sub extends Base {}\nexport declare class Base { constructor(a: string); }\n',
    )
    run('--write')
    assert.equal(snapshot().entries['@fx/a Sub.constructor'], 'constructor(a: string);')
    commit()
    put(
      'packages/a/dist/index.d.ts',
      'export declare class Sub extends Base {}\nexport declare class Base { constructor(a: number); }\n',
    )
    run('--write')
    const r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /changed: @fx\/a Sub\.constructor/)
  })
})

describe('the committed files', () => {
  test('the allowlist is a valid array of rows with reasons', () => {
    const rows = JSON.parse(readFileSync(join(ROOT, 'api-surface/allowed.json'), 'utf8'))
    assert.deepEqual(tool.allowlistProblems(rows), [])
  })

  test('the snapshot is version 1, sorted, and has an entry for every public entry point', () => {
    const snap = snapshotOf(ROOT)
    assert.equal(snap.version, 1)
    const keys = Object.keys(snap.entries)
    assert.deepEqual(
      keys,
      [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    )
    for (const { specifier } of tool.entryPoints(ROOT)) {
      assert.ok(
        keys.some((k) => k.startsWith(`${specifier} `)),
        specifier,
      )
    }
  })
})

function snapshotOf(root) {
  return JSON.parse(readFileSync(join(root, 'api-surface/surface.json'), 'utf8'))
}
