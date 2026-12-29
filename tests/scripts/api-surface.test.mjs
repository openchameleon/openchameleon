/**
 * The public-signature gate (`scripts/api-surface.cjs`), run on a throwaway git repository holding fixture
 * packages: a manifest, declaration files standing in for a build, and a committed snapshot. Nothing here needs
 * `packages/*\/dist`, so it runs before the build in `pnpm check`. The gate itself, against the real built
 * declarations, is the `api:surface:check` step after the build. The tests call the script's `main` in this
 * process, and one of them runs it as a command.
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
/** The script's command line in this process, so TypeScript is loaded once and not once per run. */
const run = (...args) => {
  const out = []
  const err = []
  const { log, error } = console
  console.log = (...a) => out.push(`${a.join(' ')}\n`)
  console.error = (...a) => err.push(`${a.join(' ')}\n`)
  let status
  try {
    status = tool.main([...args, '--root', repo], ROOT)
  } catch (e) {
    // What the script does with a thrown error when it is run as a command.
    console.error(e instanceof Error ? e.message : e)
    status = 1
  } finally {
    Object.assign(console, { log, error })
  }
  return { status, out: out.join(''), err: err.join('') }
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
const reset = () => {
  git('reset', '-q', '--hard', base)
  git('clean', '-q', '-f', '-d')
}
beforeEach(reset)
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

  test('--check fails an addition, a removal and a change, with was and now the right way round', () => {
    withMain((s) => `${s}export declare function fresh(): void;\n`)
    // The script as a command: it exits 1 on a difference, printed to standard error, and on an error of its own.
    const cli = spawnSync('node', [SCRIPT, '--check', '--root', repo], { encoding: 'utf8' })
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /added: +@fx\/a fresh\n\s+now: function fresh\(\): void;/)
    assert.doesNotMatch(cli.stderr, /removed:/)
    const broken = spawnSync('node', [SCRIPT, '--against', 'nope', '--root', repo])
    assert.equal(broken.status, 1)

    reset()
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

test('a run takes one mode: a second one is refused, never left unread', () => {
  for (const [args, left] of [
    [['--check', '--against', 'HEAD'], '--against HEAD'],
    [['--write', '--check'], '--check'],
    [['--against', 'HEAD', '--check'], '--check'],
  ]) {
    const { status, out, err } = run(...args)
    assert.equal(status, 2)
    assert.equal(out, '')
    assert.equal(err, `api-surface: one mode at a time; not run: ${left}\n`)
  }
})

describe('--against', () => {
  const breakIt = () => {
    withMain((s) => s.replace('export declare function drop(a: number): number;\n', ''))
    run('--write')
  }

  test('fails a removal, a change and an addition, each named as what it is; a row passes an addition', () => {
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

    reset()
    withMain(
      (s) =>
        `${s.replace('export declare function drop(a: number): number;\n', '').replace('widen(a: string)', 'widen(a: number)')}export declare function fresh(): void;\n`,
    )
    run('--write')
    r = run('--against', 'HEAD')
    assert.equal(r.status, 1)
    assert.match(r.err, /removed: @fx\/a drop\n\s+was: function drop\(a: number\): number;/)
    assert.match(
      r.err,
      /changed: @fx\/a widen\n\s+was: function widen\(a: string\): void;\n\s+now: function widen\(a: number\): void;/,
    )
    assert.ok(r.err.includes(`added: @fx/a fresh\n    ${NEW_MSG}`))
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

  test('a prefix row covers a new type and its members; a too-wide one is refused; it stops where a name ends', () => {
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

    reset()
    withMain((s) => `${s}export interface ShapeOptions { x: number }\n`)
    run('--write')
    commit()
    withMain(
      (s) =>
        `${s.replace('  b: number;\n}', '  b: number;\n  c?: string;\n}')}export interface ShapeOptions { x: string }\n`,
    )
    run('--write')
    allow({ entry: '@fx/a Shape*', reason: 'Shape gains c' })
    let next = run('--against', 'HEAD')
    assert.equal(next.status, 1)
    assert.match(next.err, /changed: @fx\/a ShapeOptions\.x/)
    assert.doesNotMatch(next.err, /@fx\/a Shape\.c/)
    allow(
      { entry: '@fx/a Shape*', reason: 'Shape gains c' },
      { entry: '@fx/a ShapeOptions*', reason: 'x takes a string' },
    )
    next = run('--against', 'HEAD')
    assert.equal(next.status, 0, next.err)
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
})

describe('a member added to an existing type', () => {
  const inShape = (member) => (s) => s.replace('  b: number;\n}', `  b: number;\n  ${member}\n}`)
  for (const { what, edit, key, message, excused } of [
    ...[
      ['a required property', 'c: string;', '@fx/a Shape.c'],
      ['a required method', 'run(x: number): void;', '@fx/a Shape.run'],
      ['an index signature', '[k: string]: unknown;', '@fx/a Shape.[index:string]'],
      ['a call signature', '(n: number): string;', '@fx/a Shape.[call]'],
    ].map(([what, member, key]) => ({
      what: `fails ${what} with the required-member message`,
      edit: inShape(member),
      key,
      message: REQUIRED_MSG,
    })),
    {
      what: 'an optional member is a new entry, not a required one, and a row excuses it',
      edit: inShape('c?: string;'),
      key: '@fx/a Shape.c',
      message: NEW_MSG,
      excused: true,
    },
    {
      what: 'a required member of an existing object type alias names its parent',
      edit: (s) => s.replace('{ a: string }', '{ a: string; b: number }'),
      key: '@fx/a Opts.b',
      message: `${REQUIRED_MSG} (@fx/a Opts)`,
    },
    {
      what: 'a required member of a new interface binds no existing implementer',
      edit: (s) => `${s}export interface Fresh { r: string; m(): void }\n`,
      key: '@fx/a Fresh.r',
      message: NEW_MSG,
    },
  ]) {
    test(what, () => {
      withMain(edit)
      assert.equal(run('--write').status, 0)
      const r = run('--against', 'HEAD')
      assert.equal(r.status, 1)
      assert.ok(r.err.includes(`added: ${key}\n    ${message}`), r.err)
      if (message === NEW_MSG) assert.ok(!r.err.includes(REQUIRED_MSG), r.err)
      if (excused) {
        allow({ entry: key, reason: 'agreed' })
        const passed = run('--against', 'HEAD')
        assert.equal(passed.status, 0, passed.err)
      }
    })
  }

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
