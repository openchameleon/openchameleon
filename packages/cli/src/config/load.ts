import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Flags } from '../args.js'
import { UsageError } from '../errors.js'
import { quoted } from '../text.js'

/** The file the CLI looks for in the current folder when `--config` is not given. */
export const CONFIG_FILE = 'openchameleon.config.json'

/** Where to find one set of experiment documents: what the config file's environment holds. */
export interface Target {
  readonly bucket: string
  readonly prefix: string
  readonly region?: string
  readonly endpoint?: string
}

/** A resolved target and any advice that goes with it (printed on stderr, never part of a result). */
export interface Resolved {
  readonly target: Target
  readonly warnings: readonly string[]
}

const FIELDS = ['bucket', 'region', 'endpoint', 'prefix'] as const

/** A key that names a secret, whatever its spelling: `secretAccessKey`, `aws_access_key_id`, `Token`... */
const CREDENTIAL_KEY = /secret|accesskey|token|password|credential|apikey/

function credentialLike(key: string): boolean {
  return CREDENTIAL_KEY.test(key.toLowerCase().replace(/[-_\s]/g, ''))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Every credential-looking field under `value`, at any depth, as a dotted path. */
function credentialFields(value: unknown, path: string): string[] {
  if (!isObject(value)) return []
  return Object.entries(value).flatMap(([key, inner]) => {
    const here = `${path}.${key}`
    return credentialLike(key) ? [here] : credentialFields(inner, here)
  })
}

/** Every credential-looking field in a config file. An environment's own name is not a field. */
function credentialFieldsOfFile(config: unknown): string[] {
  if (!isObject(config)) return []
  const { environments, ...rest } = config
  const found = credentialFields(rest, '').map((path) => path.slice(1))
  if (!isObject(environments)) return found
  for (const [name, environment] of Object.entries(environments)) {
    found.push(...credentialFields(environment, `environments.${name}`))
  }
  return found
}

async function readConfig(path: string, name: string, explicit: boolean): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (!explicit && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new UsageError(`cannot read the config file ${name}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new UsageError(`the config file ${name} is not valid JSON`)
  }
}

/** An environment's endpoint with a user name or password is refused whichever environment is chosen. */
function refuseUserInfo(endpoint: string, where: string): void {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return
  }
  if (url.username !== '' || url.password !== '') {
    throw new UsageError(
      `the endpoint of ${where} must not hold a user name or password: credentials come from the ` +
        'AWS environment, profile or role',
    )
  }
}

/** The environments map of a config file, checked: credential fields refused, anything else unknown refused. */
function environmentsOf(config: unknown, name: string): Record<string, Target> {
  const credentials = credentialFieldsOfFile(config)
  if (credentials.length > 0) {
    throw new UsageError(
      `the config file ${name} must not hold credentials: remove the field '${credentials[0]}' ` +
        '(credentials come from the AWS environment, profile or role)',
    )
  }
  if (!isObject(config)) throw new UsageError(`the config file ${name} must hold a JSON object`)
  for (const key of Object.keys(config)) {
    if (key !== 'environments') throw new UsageError(`unknown field '${key}' in ${name}`)
  }
  const { environments } = config
  if (!isObject(environments) || Object.keys(environments).length === 0) {
    throw new UsageError(
      `the config file ${name} needs an 'environments' object with at least one environment`,
    )
  }
  const result: Record<string, Target> = {}
  for (const [environment, value] of Object.entries(environments)) {
    if (!isObject(value)) throw new UsageError(`environment '${environment}' must be an object`)
    for (const [key, field] of Object.entries(value)) {
      if (!(FIELDS as readonly string[]).includes(key)) {
        throw new UsageError(`unknown field '${key}' in environment '${environment}'`)
      }
      if (typeof field !== 'string') {
        throw new UsageError(`field '${key}' of environment '${environment}' must be a string`)
      }
    }
    if (typeof value.endpoint === 'string')
      refuseUserInfo(value.endpoint, `environment '${environment}'`)
    if (typeof value.bucket !== 'string' || value.bucket === '') {
      throw new UsageError(`environment '${environment}' needs a 'bucket'`)
    }
    result[environment] = {
      bucket: value.bucket,
      prefix: typeof value.prefix === 'string' ? value.prefix : '',
      ...(typeof value.region === 'string' ? { region: value.region } : {}),
      ...(typeof value.endpoint === 'string' ? { endpoint: value.endpoint } : {}),
    }
  }
  return result
}

function chooseEnvironment(
  environments: Record<string, Target>,
  wanted: string | undefined,
  name: string,
): Target {
  const names = Object.keys(environments)
  if (wanted !== undefined) {
    const found = Object.hasOwn(environments, wanted) ? environments[wanted] : undefined
    if (found === undefined) {
      throw new UsageError(`no environment '${wanted}' in ${name}: it has ${names.join(', ')}`)
    }
    return found
  }
  const [only] = names
  if (names.length === 1 && only !== undefined) return environments[only] as Target
  throw new UsageError(
    `${name} has ${names.length} environments, so --env is required: ${names.join(', ')}`,
  )
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Read an endpoint as a URL, refusing what the CLI must not carry on with. No message here repeats
 * the text it was given: a mistyped endpoint can hold a password, and an error goes to logs.
 */
function parseEndpoint(endpoint: string): URL {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new UsageError('the endpoint is not a valid URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new UsageError(
      'the endpoint must not hold a user name or password: credentials come from the AWS ' +
        'environment, profile or role',
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UsageError('the endpoint must be an https:// or http:// URL')
  }
  return url
}

/**
 * Advice for an endpoint that is not HTTPS and not on this machine. A malformed endpoint, one with a
 * user name or password, or one that is not http or https is a usage error. The advice names only
 * the origin (scheme, host and port), never the path, query or anything else the URL holds.
 */
export function endpointAdvice(endpoint: string): string[] {
  const url = parseEndpoint(endpoint)
  if (url.protocol === 'https:') return []
  if (LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost')) return []
  return [
    `the endpoint '${url.origin}' is not HTTPS: use https:// for any store that is not on this machine`,
  ]
}

/**
 * Work out which store a command talks to. The file is `--config`, or `openchameleon.config.json` in
 * `cwd` when it exists. With a file, `--env` picks the environment (required when there are several);
 * `--bucket`, `--endpoint` and `--prefix` then override that environment's fields. With no file,
 * `--bucket` is required and the other two are optional.
 */
export async function resolveTarget(flags: Flags, cwd: string): Promise<Resolved> {
  const explicit = flags.config !== undefined
  const path = resolve(cwd, flags.config ?? CONFIG_FILE)
  // The config path as messages show it, judged by what was typed.
  const name = quoted(flags.config ?? CONFIG_FILE, path)
  const config = await readConfig(path, name, explicit)
  let base: Target | undefined
  if (config !== undefined) {
    base = chooseEnvironment(environmentsOf(config, name), flags.env, name)
  } else {
    if (flags.env !== undefined) {
      throw new UsageError(`--env needs a config file, and none was found (looked for ${name})`)
    }
    if (flags.bucket === undefined) {
      throw new UsageError(
        `no config file found (looked for ${name}): create one, pass --config, or pass --bucket for a one-off command`,
      )
    }
  }
  const bucket = flags.bucket ?? (base as Target).bucket
  const endpoint = flags.endpoint ?? base?.endpoint
  const target: Target = {
    bucket,
    prefix: flags.prefix ?? base?.prefix ?? '',
    ...(base?.region === undefined ? {} : { region: base.region }),
    ...(endpoint === undefined ? {} : { endpoint }),
  }
  return { target, warnings: endpoint === undefined ? [] : endpointAdvice(endpoint) }
}
