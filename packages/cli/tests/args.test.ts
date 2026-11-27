import { describe, expect, it } from 'vitest'
import { parseArguments } from '@/args.js'
import { UsageError } from '@/errors.js'

describe('reading the command line', () => {
  it('splits the command word from its arguments and the flags', () => {
    const parsed = parseArguments(['show', 'paywall', '--env', 'dev', '--json'])
    expect(parsed.command).toBe('show')
    expect(parsed.positionals).toEqual(['paywall'])
    expect(parsed.flags).toEqual({
      json: true,
      yes: false,
      help: false,
      version: false,
      apply: false,
      env: 'dev',
    })
  })

  it('accepts every global flag, in any position', () => {
    const parsed = parseArguments([
      '--config',
      'c.json',
      '--bucket',
      'b',
      '--endpoint',
      'http://localhost:9000',
      '--prefix',
      'app/',
      '--operator',
      'alice',
      '--yes',
      'list',
      '-h',
      '-v',
    ])
    expect(parsed.command).toBe('list')
    expect(parsed.flags).toEqual({
      json: false,
      yes: true,
      help: true,
      version: true,
      apply: false,
      config: 'c.json',
      bucket: 'b',
      endpoint: 'http://localhost:9000',
      prefix: 'app/',
      operator: 'alice',
    })
  })

  it('reads every flag of import, the old store ones included', () => {
    const parsed = parseArguments([
      'import',
      '--from-bucket',
      'old',
      '--from-prefix',
      'legacy/',
      '--from-region',
      'eu-west-1',
      '--from-endpoint',
      'http://localhost:9000',
      '--defaults',
      'defaults.json',
      '--map',
      'map',
      '--apply',
    ])
    expect(parsed.command).toBe('import')
    expect(parsed.flags).toMatchObject({
      apply: true,
      fromBucket: 'old',
      fromPrefix: 'legacy/',
      fromRegion: 'eu-west-1',
      fromEndpoint: 'http://localhost:9000',
      defaults: 'defaults.json',
      map: 'map',
    })
    expect(parseArguments(['import', '--from-dir', 'copy']).flags.fromDir).toBe('copy')
    expect(parseArguments(['import', '--from-prefix', '']).flags.fromPrefix).toBe('')
  })

  it('finds no command in an empty line', () => {
    expect(parseArguments([]).command).toBeUndefined()
  })

  it('accepts an empty --prefix, which means the bucket root', () => {
    expect(parseArguments(['list', '--prefix', '']).flags.prefix).toBe('')
  })
})

describe('a bad command line is a usage error that names the problem', () => {
  it('names an unknown flag', () => {
    expect(() => parseArguments(['list', '--nope'])).toThrow(
      new UsageError("unknown option '--nope'"),
    )
  })

  it('names a flag with no value', () => {
    expect(() => parseArguments(['list', '--env'])).toThrow(
      new UsageError("option '--env' needs a value"),
    )
  })

  it.each([
    'config',
    'env',
    'bucket',
    'endpoint',
    'operator',
    'from-bucket',
    'from-region',
    'from-endpoint',
    'from-dir',
    'defaults',
    'map',
  ])('refuses an empty --%s', (name) => {
    expect(() => parseArguments(['list', `--${name}`, ''])).toThrow(
      new UsageError(`option '--${name}' needs a value`),
    )
  })

  it('refuses a value given to a switch', () => {
    expect(() => parseArguments(['list', '--json=yes'])).toThrow(UsageError)
  })
})
