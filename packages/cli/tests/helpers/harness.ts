import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IStorageAdapter } from 'openchameleon/adapter-kit'
import { OpenChameleon, type ManagementHandle } from 'openchameleon'
import { run } from '@/run.js'
import { createStorage } from '@/storage.js'
import type { Target } from '@/config/load.js'
import {
  FAKE_BUCKET,
  fakeS3,
  type FakeS3,
  type FakeS3Flaws,
} from '../../../s3/tests/helpers/fake-s3-client.js'

export { FAKE_BUCKET }

/** The moment every run of the CLI believes it is, so times it records can be compared exactly. */
export const NOW = Date.UTC(2026, 11, 1, 12, 0, 0, 0)

/** What one run of the CLI did, as a user sees it: the exit code and both streams. */
export interface Outcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  /** `stdout` parsed as JSON. */
  json(): unknown
}

/** The terminal the next runs have: the questions asked so far, and a hook for what happens while one is open. */
export interface Terminal {
  readonly questions: string[]
  /** `act` runs when each question is asked, before it is answered; it gets the question's number from 1. */
  whileAsking(act: (number: number) => Promise<unknown>): void
}

export interface Harness {
  /** The mocked S3 client behind every command. */
  readonly fake: FakeS3
  /** The folder the CLI runs in. */
  readonly dir: string
  /** The environment the next runs see; empty unless a test sets it. */
  readonly env: { OPENCHAMELEON_OPERATOR?: string }
  /** The targets the CLI asked storage for, in order. */
  readonly targets: Target[]
  /** Run the CLI with these arguments, in `dir`. */
  run(...args: string[]): Promise<Outcome>
  /** Write a file under `dir`. */
  write(name: string, content: string): Promise<void>
  /** Write `openchameleon.config.json` in `dir`. */
  config(environments: Record<string, Record<string, unknown>>): Promise<void>
  /** A management handle on the mocked store, for putting documents there. */
  manage(instance: string, prefix?: string): Promise<ManagementHandle>
  /**
   * Give the next runs a terminal: each question is recorded in `questions` and answered with the
   * next of `answers` (an empty line once they run out). Without this, runs have no terminal.
   */
  terminal(...answers: string[]): Terminal
  /** Run with a storage adapter of the test's choosing instead of the mocked client. */
  runWith(storage: IStorageAdapter, ...args: string[]): Promise<Outcome>
  cleanup(): Promise<void>
}

/** A fresh folder and a fresh mocked store (misbehaving as `flaws` say); `cleanup` removes the folder. */
export async function harness(flaws: FakeS3Flaws = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'openchameleon-cli-'))
  const fake = fakeS3(flaws)
  const targets: Target[] = []
  const env: Harness['env'] = {}
  let tty:
    { questions: string[]; answers: string[]; act?: (n: number) => Promise<unknown> } | undefined

  async function runOn(
    storage: (target: Target) => IStorageAdapter,
    args: readonly string[],
  ): Promise<Outcome> {
    let stdout = ''
    let stderr = ''
    const code = await run(args, {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
      cwd: dir,
      env,
      // The old bucket is read with the same mocked client, so one fake holds both stores.
      sourceClient: () => fake.client,
      now: () => NOW,
      ...(tty === undefined
        ? {}
        : {
            prompt: async (question: string) => {
              tty?.questions.push(question)
              await tty?.act?.(tty.questions.length)
              return tty?.answers.shift() ?? ''
            },
          }),
      storage: (target) => {
        targets.push(target)
        return storage(target)
      },
    })
    return { code, stdout, stderr, json: () => JSON.parse(stdout) as unknown }
  }

  const harnessed: Harness = {
    fake,
    dir,
    env,
    targets,
    run: (...args) =>
      runOn(
        // The mocked client takes the place of the endpoint, which the real adapter would build a client from.
        (target) =>
          createStorage({ bucket: target.bucket, prefix: target.prefix }, { client: fake.client }),
        args,
      ),
    terminal(...answers) {
      const state: NonNullable<typeof tty> = { questions: [], answers: [...answers] }
      tty = state
      return {
        questions: state.questions,
        whileAsking: (act) => {
          state.act = act
        },
      }
    },
    runWith: (storage, ...args) => runOn(() => storage, args),
    async write(name, content) {
      await mkdir(dirname(join(dir, name)), { recursive: true })
      await writeFile(join(dir, name), content)
    },
    config: (environments) =>
      harnessed.write('openchameleon.config.json', JSON.stringify({ environments })),
    manage: (instance, prefix = '') =>
      OpenChameleon.manage(instance, {
        storage: createStorage({ bucket: FAKE_BUCKET, prefix }, { client: fake.client }),
      }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
  return harnessed
}

/** What \`create\` and \`update\` say on standard error for a file written without \`--default\`. */
export const UNCHECKED =
  "note: the payload was not checked against your code's default: give --default <file.json>\n"

/** An experiment file's contents, valid by default; `over` replaces fields. */
export function experimentFile(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: 'paywall-2026',
    label: 'Paywall test, 2026',
    unit: 'user',
    control: {
      name: 'control',
      data: { layout: 'classic' },
      locales: { es: { layout: 'clásico' } },
    },
    variations: [
      {
        name: 'slideshow',
        data: { layout: 'slideshow' },
        locales: { es: { layout: 'presentación' } },
      },
    ],
    splits: [50, 50],
    ...over,
  })
}

/** Time stamps replaced by `<time>`, so output can be compared whole. */
export function withoutTimes(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<time>')
}
