import { ALGORITHM_VERSION } from '@/core/bucket.js'
import { bucketFor } from '@/core/bucket.js'
import { murmur3_32 } from '@/core/hash.js'
import { N_BUCKETS, countsToRanges } from '@/core/splits.js'

/** The version of the vectors file itself. Any change to the published vectors raises it. */
export const SPEC_VERSION = 2

/** The assignment algorithm the vectors describe: the one the library implements. */
export { ALGORITHM_VERSION }

const SEED = 2903771455
const encoder = new TextEncoder()

function digestOf(seed: number, id: string): number {
  return murmur3_32(encoder.encode(id), seed)
}

/** Arm names for a table of this many arms, control first. */
function armNames(count: number): string[] {
  if (count === 2) return ['control', 'treatment']
  return ['control', ...Array.from({ length: count - 1 }, (_, i) => `variant-${i + 1}`)]
}

const TABLES = {
  half: [5000, 5000],
  thirds: [3300, 3300, 3400],
  tenNinety: [1000, 9000],
  oneNinetynine: [100, 9900],
  zeroControl: [0, 10000],
  zeroMiddle: [5000, 0, 5000],
  tenEven: Array.from({ length: 10 }, () => 1000),
  oneOverHalf: [5001, 4999],
  fineThirds: [3334, 3333, 3333],
  oddHundred: [101, 9899],
  allControl: [10000, 0],
} as const

interface Case {
  id: unknown
  seed: number
  arms: string[]
  splits: number[]
  digest: number
  bucket: number
  variation: string
}

function makeCase(id: string | number, seed: number, splits: readonly number[]): Case {
  const arms = armNames(splits.length)
  const text = String(id)
  const digest = digestOf(seed, text)
  const bucket = bucketFor(seed, text)
  const variation = countsToRanges(arms, splits).find(
    (r) => bucket >= r.start && bucket < r.end,
  )?.variation
  if (variation === undefined) throw new Error('splits must cover every bucket')
  return { id, seed, arms, splits: [...splits], digest, bucket, variation }
}

/** The first ids of `prefix-0`, `prefix-1`, ... found for each wanted bucket. */
function firstIdPerBucket(prefix: string, wanted: ReadonlySet<number>): Map<number, string> {
  const found = new Map<number, string>()
  for (let i = 0; found.size < wanted.size; i += 1) {
    if (i > 5_000_000) throw new Error('boundary search did not finish')
    const id = `${prefix}-${i}`
    const bucket = bucketFor(SEED, id)
    if (wanted.has(bucket) && !found.has(bucket)) found.set(bucket, id)
  }
  return found
}

/** The buckets on each side of every range edge, and the first and last bucket. */
function edgeBuckets(splits: readonly number[]): number[] {
  const buckets = [0, N_BUCKETS - 1]
  let edge = 0
  for (const count of splits.slice(0, -1)) {
    edge += count
    if (edge > 0 && edge < N_BUCKETS) buckets.push(edge - 1, edge)
  }
  return buckets
}

function verbatimCases(): Case[] {
  const half = TABLES.half
  const ids: (string | number)[] = [
    'user-42',
    123,
    '123',
    ' padded ',
    'MiXeD',
    'mixed',
    'a:b:c',
    '\u00e9',
    'e\u0301',
    '\u65e5\u672c\u8a9e\u306e\u30e6\u30fc\u30b6\u30fc',
    '\u{1f600}',
    '\u00c9',
    'a\tb',
    'a\nb',
    'a\rb',
    'a\u00a0b',
    'a\u0000b',
    '\ufeffuser-42',
    '\ufffe',
    '\uffff',
    '\u{10ffff}',
    '\ud7ff',
    '\ue000',
    '0123456789abcdef0123456789abcdef',
    String(SEED),
    0,
    -0,
    -7,
    9007199254740991,
    -9007199254740991,
    '0',
    '-7',
    'a'.repeat(256),
    '\u00e9'.repeat(128),
  ]
  for (let size = 1; size <= 8; size += 1) ids.push('abcdefgh'.slice(0, size))
  return ids.map((id) => makeCase(id, SEED, half))
}

function digestSideCases(): Case[] {
  const high: Case[] = []
  const low: Case[] = []
  for (let i = 0; high.length < 6 || low.length < 6; i += 1) {
    const id = `digest-${i}`
    const digest = digestOf(SEED, id)
    if (digest >= 2 ** 31 && high.length < 6) high.push(makeCase(id, SEED, TABLES.half))
    if (digest < 2 ** 31 && low.length < 6) low.push(makeCase(id, SEED, TABLES.thirds))
  }
  return [...high, ...low]
}

function edgeCases(): Case[] {
  const tables = Object.values(TABLES)
  const wanted = new Set(tables.flatMap((table) => edgeBuckets(table)))
  const ids = firstIdPerBucket('edge', wanted)
  const cases: Case[] = []
  for (const table of tables) {
    for (const bucket of new Set(edgeBuckets(table))) {
      cases.push(makeCase(ids.get(bucket) as string, SEED, table))
    }
  }
  return cases
}

/** Seeds a port is likely to get wrong: zero, small ones, the top bit and the largest. */
const NAMED_SEEDS = [0, 1, 17, 299, 2 ** 31, 0xffffffff, SEED]

function seedCases(): Case[] {
  const ids = ['7c9e6679-7425-40de-944b-e07fc1f90ae7', 'alice', 'user-6565']
  return [
    ...NAMED_SEEDS.flatMap((seed) => ids.map((id) => makeCase(id, seed, TABLES.half))),
    // Bucket 5000: the control holds it at 5001 to 4999 and the other arm at 5000 to 5000.
    makeCase('user-6565', 17, TABLES.oneOverHalf),
  ]
}

/**
 * An id whose digest lands just below a bucket edge: scaled by 2^32 - 1, a likely slip, it falls in the
 * next bucket, and the range edge there puts it in the other arm. About one id in 860,000 shows the
 * difference, so no other case would.
 */
function scaleCases(): Case[] {
  return [makeCase('user-1728012', 17, [7735, 2265])]
}

function bulkCases(): Case[] {
  const seeds = [0, 0xffffffff, SEED, 2 ** 31, 0xdeadbeef]
  const tables = [
    TABLES.half,
    TABLES.thirds,
    TABLES.tenNinety,
    TABLES.oneNinetynine,
    TABLES.oneOverHalf,
    TABLES.fineThirds,
    TABLES.oddHundred,
    TABLES.allControl,
  ]
  const ids: string[] = []
  for (let i = 0; i < 40; i += 1) ids.push(`user-${i * 7}`)
  for (let i = 0; i < 10; i += 1)
    ids.push(`8d4f1c2e-5a6b-4c7d-8e9f-0000000000${String(i).padStart(2, '0')}`)
  const cases: Case[] = []
  seeds.forEach((seed, s) => {
    ids.forEach((id, i) =>
      cases.push(makeCase(id, seed, tables[(s + i) % tables.length] as readonly number[])),
    )
  })
  return cases
}

interface InvalidId {
  id: unknown
  why: string
}

const INVALID: InvalidId[] = [
  { id: '', why: 'the empty string' },
  { id: 1.5, why: 'a number that is not an integer' },
  { id: 9007199254740992, why: 'an integer above 2^53 - 1, which a double cannot hold exactly' },
  { id: -9007199254740992, why: 'an integer below -(2^53 - 1)' },
  { id: true, why: 'a boolean' },
  { id: null, why: 'null' },
  { id: { id: 'user-42' }, why: 'an object' },
  { id: ['user-42'], why: 'an array' },
  { id: 'x'.repeat(257), why: 'a string of 257 UTF-8 bytes, one over the 256-byte limit' },
  {
    id: '\u00e9'.repeat(129),
    why: 'a string of 129 two-byte characters, 258 UTF-8 bytes, over the limit although it is only 129 characters',
  },
]

interface InvalidUtf16 {
  codeUnits: number[]
  why: string
}

/** Ids given as UTF-16 code units, since a lone surrogate cannot be written as well-formed JSON text. */
const INVALID_UTF16: InvalidUtf16[] = [
  { codeUnits: [0xd800], why: 'a lone high surrogate, which has no UTF-8 form' },
  { codeUnits: [0x61, 0xdc00], why: 'the letter a, then a lone low surrogate' },
]

interface InvalidUtf8 {
  hex: string
  why: string
}

/**
 * Ids given as bytes that are not well-formed UTF-8, as lower-case hex pairs. A JS string cannot
 * hold them, and JSON text cannot carry them, so a port in a byte-string language builds the id from
 * these bytes. The entries cover overlong encodings (of NUL, U+07FF and U+FFFF), an encoded surrogate, a code point above
 * U+10FFFF, bytes that never occur in UTF-8, a lead byte followed by a non-continuation byte, a
 * stray continuation byte, truncated sequences, and ill-formed bytes after valid ASCII.
 */
const INVALID_UTF8: InvalidUtf8[] = [
  { hex: 'ff', why: 'the byte ff, which never occurs in UTF-8' },
  { hex: 'c0 80', why: 'an overlong encoding of NUL (c0 is never a lead byte)' },
  { hex: 'c1 bf', why: 'an overlong encoding of U+007F (c1 is never a lead byte)' },
  { hex: 'e0 80 80', why: 'an overlong three-byte encoding of NUL' },
  { hex: 'ed a0 80', why: 'the surrogate code point U+D800 encoded in UTF-8' },
  { hex: 'f4 90 80 80', why: 'a code point above U+10FFFF (U+110000)' },
  { hex: 'f5 80 80 80', why: 'the lead byte f5, which never occurs in UTF-8' },
  { hex: 'e2 82', why: 'a three-byte sequence cut off after two bytes' },
  { hex: 'f0 80 80 80', why: 'an overlong four-byte encoding of NUL' },
  { hex: 'e0 9f bf', why: 'an overlong three-byte encoding of U+07FF, which fits in two bytes' },
  {
    hex: 'f0 8f bf bf',
    why: 'an overlong four-byte encoding of U+FFFF, which fits in three bytes',
  },
  { hex: 'ed b0 80', why: 'a lone low surrogate (U+DC00) encoded in UTF-8' },
  {
    hex: 'ed a0 bd ed b8 80',
    why: 'a surrogate pair (U+D83D, U+DE00) encoded as two three-byte sequences, the CESU-8 form of U+1F600',
  },
  { hex: 'c3 28', why: 'a lead byte followed by 28, which is not a continuation byte' },
  { hex: 'f0 9f 98', why: 'a four-byte sequence cut off after three bytes' },
  { hex: '80', why: 'a stray continuation byte with no lead byte' },
  { hex: '75 73 65 72 ff', why: 'valid ASCII (user) followed by the byte ff' },
]

/** Escape every non-ASCII character, so the file's bytes are plain ASCII and cannot be normalized. */
function asciiOnly(text: string): string {
  return text.replace(
    /[\u0080-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces)
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? line : pad + line))
    .join('\n')
}

const ALGORITHM = {
  hash: 'MurmurHash3 x86 32-bit',
  seed: 'the experiment seed, a whole number from 0 to 4294967295',
  input: 'the UTF-8 bytes of the id as a string',
  digest: 'the hash read as an unsigned 32-bit integer',
  buckets: N_BUCKETS,
  bucket: 'floor(digest * buckets / 2^32), the same as (digest * buckets) >> 32 in 64-bit integers',
  variation:
    'the arm whose half-open range [start, end) holds the bucket; ranges are running totals of splits in arm order, so a count of 0 is a range no bucket falls in',
  id: 'a string is used exactly as given; a safe integer becomes its decimal digits; anything else, an empty string, a string with a lone surrogate or bytes that are not well-formed UTF-8, or a string over 256 UTF-8 bytes is invalid',
}

const SEED_B = 1180442671

const UNIFORMITY = {
  requiredForCompatibility: false,
  test: 'Pearson chi-square',
  significance: 0.001,
  seedA: SEED,
  seedB: SEED_B,
  stringIds: { pattern: 'user-<n>', first: 0, last: 99999, count: 100000 },
  integerIds: { first: 1, last: 100000, count: 100000 },
  goodnessOfFit: {
    description:
      'for each row, assign every id with the seed and splits given, count the ids per arm, and compare with the shares of the split: sum over arms of (observed - expected)^2 / expected, expected = ids * splitCount / 10000, degrees of freedom = arms - 1',
    checks: [
      { ids: 'stringIds', seed: 'seedA', splits: [5000, 5000] },
      { ids: 'stringIds', seed: 'seedA', splits: [3300, 3300, 3400] },
      { ids: 'stringIds', seed: 'seedA', splits: [1000, 9000] },
      { ids: 'integerIds', seed: 'seedA', splits: [5000, 5000] },
    ],
  },
  independence: {
    description:
      'for each row, assign every id under both seeds with the same splits, build a k by k table of the arm under the first seed (rows) against the arm under the second seed (columns), and compare with the table expected from independence: sum over cells of (observed - expected)^2 / expected, expected = row total * column total / ids, degrees of freedom = (k - 1)^2',
    checks: [
      { ids: 'stringIds', firstSeed: 'seedA', secondSeed: 'seedB', splits: [5000, 5000] },
      { ids: 'stringIds', firstSeed: 'seedA', secondSeed: 'seedB', splits: [3300, 3300, 3400] },
    ],
  },
  criticalValues: { '1': 10.828, '2': 13.816, '4': 18.467 },
}

/** Pretty JSON with every array of plain numbers kept on one line. */
function compactJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /\[\s+([\d.,\s-]+?)\s+\]/g,
    (_m, inner: string) =>
      `[${inner
        .split(',')
        .map((n) => n.trim())
        .join(', ')}]`,
  )
}

/**
 * The exact text of the vectors file. Pure: it reads no file and no clock. Every byte is decided
 * here: key order, indentation, one case per line, plain ASCII and a final newline.
 */
export function generateVectorsText(): string {
  const cases = [
    ...verbatimCases(),
    ...digestSideCases(),
    ...edgeCases(),
    ...seedCases(),
    ...scaleCases(),
    ...bulkCases(),
  ]
  const lines: string[] = ['{']
  lines.push(`  "specVersion": ${SPEC_VERSION},`)
  lines.push(`  "algorithmVersion": ${ALGORITHM_VERSION},`)
  lines.push(`  "algorithm": ${indent(JSON.stringify(ALGORITHM, null, 2), 2)},`)
  lines.push(`  "uniformity": ${indent(compactJson(UNIFORMITY), 2)},`)
  lines.push('  "cases": [')
  cases.forEach((c, i) => {
    // JSON.stringify writes -0 as 0, so the literal is put into the text by hand.
    const text = JSON.stringify(c)
    const line = Object.is(c.id, -0) ? text.replace('{"id":0,', '{"id":-0,') : text
    lines.push(`    ${line}${i === cases.length - 1 ? '' : ','}`)
  })
  lines.push('  ],')
  lines.push('  "invalid": [')
  INVALID.forEach((item, i) => {
    lines.push(`    ${JSON.stringify(item)}${i === INVALID.length - 1 ? '' : ','}`)
  })
  lines.push('  ],')
  lines.push('  "invalidUtf16": [')
  INVALID_UTF16.forEach((item, i) => {
    lines.push(`    ${JSON.stringify(item)}${i === INVALID_UTF16.length - 1 ? '' : ','}`)
  })
  lines.push('  ],')
  lines.push('  "invalidUtf8": [')
  INVALID_UTF8.forEach((item, i) => {
    lines.push(`    ${JSON.stringify(item)}${i === INVALID_UTF8.length - 1 ? '' : ','}`)
  })
  lines.push('  ]')
  lines.push('}')
  return asciiOnly(`${lines.join('\n')}\n`)
}
