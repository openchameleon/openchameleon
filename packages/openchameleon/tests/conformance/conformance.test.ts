import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ALGORITHM_VERSION as CORE_ALGORITHM_VERSION, assign } from '@/core/assign.js'
import { normalizeId, placeId } from '@/core/bucket.js'
import { murmur3_32, murmur3_32Ascii } from '@/core/hash.js'
import { N_BUCKETS, countsToRanges } from '@/core/splits.js'
import { serve } from '@/runtime/serve.js'
import { compileInstance } from '@/runtime/snapshot.js'
import type { SnapshotEntry } from '@/runtime/snapshot.js'
import { armCounts, goodnessOfFit, independence } from '../helpers/chi-square.js'
import { ALGORITHM_VERSION, SPEC_VERSION, generateVectorsText } from './generate.js'
import { runVectors } from './runner.js'
import type { Implementation, VectorsFile } from './runner.js'

const FILE_URL = new URL('./assignment-vectors.json', import.meta.url)
const encoder = new TextEncoder()

// OPENCHAMELEON_WRITE_VECTORS=1 (the vectors:write script) rewrites the file from the generator.
if (process.env.OPENCHAMELEON_WRITE_VECTORS === '1') {
  writeFileSync(FILE_URL, generateVectorsText())
}

const fileText = readFileSync(FILE_URL, 'utf8')
const file = JSON.parse(fileText) as VectorsFile

interface Variant {
  ignoreSeed?: boolean
  seedInKey?: boolean
  modulo?: boolean
  xorDigest?: boolean
  signed?: boolean
  numberText?: (n: number) => string
  inclusiveEnd?: boolean
}

/**
 * The public `assign()`, which decides the bucket and the arm by the same rule as a request. The digest
 * is not part of its result, so it is computed from the same bytes to compare with the file.
 */
function library(): Implementation {
  return (id, seed, arms, splits) => {
    const result = assign(id, {
      seed,
      algorithmVersion: CORE_ALGORITHM_VERSION,
      table: countsToRanges(arms, splits),
    })
    if (result.kind === 'invalid') return 'invalid'
    const normalized = normalizeId(id)
    if (!normalized.ok) throw new Error('assign accepted an id the id rule refuses')
    const digest = murmur3_32(encoder.encode(normalized.id), seed)
    const variation = result.kind === 'assigned' ? result.variation : 'unassigned'
    return { digest, bucket: result.bucket, variation }
  }
}

/**
 * What `getVariation` runs: an instance prepared by `compileInstance`, served by `serve`. The bucket
 * and the digest are not in its result, so they come from the two functions it places an id with.
 */
function served(): Implementation {
  return (id, seed, arms, splits) => {
    const [control, ...variations] = arms.map((name) => ({ name, data: {} }))
    const experiment = {
      name: 'vectors',
      unit: 'user',
      algorithmVersion: CORE_ALGORITHM_VERSION,
      seed,
      splits,
      control,
      variations,
    }
    const entry = {
      name: 'vectors',
      version: '1',
      configVersion: 'vectors',
      experiments: [{ experiment, view: { state: 'live', revision: 1 } }],
    } as unknown as SnapshotEntry
    const { view } = compileInstance('vectors', entry, () => true)
    let refused = false
    const result = serve(
      { name: 'vectors', default: {}, report: () => void (refused = true) },
      view,
      id,
      undefined,
    )
    if (refused) return 'invalid'
    const placed = placeId(seed, id)
    if (!placed.ok) throw new Error('getVariation served an id placeId refuses')
    const onePass = murmur3_32Ascii(placed.id, seed)
    const digest = onePass < 0 ? murmur3_32(encoder.encode(placed.id), seed) : onePass
    return { digest, bucket: placed.bucket, variation: result.variation ?? 'unassigned' }
  }
}

/**
 * A reference composed from the library's pieces the way the algorithm says, with one optional
 * deviation, so each mutant below differs from a passing implementation in exactly one place.
 */
function implementation(variant: Variant = {}): Implementation {
  return (id, seed, arms, splits) => {
    const normalized = normalizeId(id)
    if (!normalized.ok) return 'invalid'
    const text =
      typeof id === 'number' && variant.numberText ? variant.numberText(id) : normalized.id
    const key = variant.seedInKey ? `${seed}:${text}` : text
    let digest = murmur3_32(encoder.encode(key), variant.ignoreSeed ? 0 : seed)
    if (variant.xorDigest) digest = (digest ^ 0x80000000) >>> 0
    if (variant.signed) digest = digest | 0
    const bucket = variant.modulo ? digest % N_BUCKETS : Math.floor((digest * N_BUCKETS) / 2 ** 32)
    const ranges = countsToRanges(arms, splits)
    const hit = ranges.find((r) =>
      variant.inclusiveEnd
        ? bucket >= r.start && bucket <= r.end && r.end > r.start
        : bucket >= r.start && bucket < r.end,
    )
    return { digest, bucket, variation: hit?.variation ?? 'unassigned' }
  }
}

describe('the conformance vectors file', () => {
  it('parses, states both versions, and keeps every table well formed', () => {
    expect(file.specVersion).toBe(SPEC_VERSION)
    expect(file.specVersion).toBe(2)
    expect(file.algorithmVersion).toBe(ALGORITHM_VERSION)
    expect(file.algorithmVersion).toBe(2)
    expect(file.cases.length).toBeGreaterThan(200)
    for (const c of file.cases) {
      expect(c.arms.length).toBe(c.splits.length)
      expect(c.arms[0]).toBe('control')
      expect(c.splits.reduce((a, b) => a + b, 0)).toBe(N_BUCKETS)
    }
    for (const item of file.invalid) expect(item.why.length).toBeGreaterThan(0)
    expect(file.invalidUtf8.length).toBeGreaterThanOrEqual(17)
    expect(new Set(file.invalidUtf8.map((item) => item.hex)).size).toBe(file.invalidUtf8.length)
    for (const item of file.invalidUtf8) {
      expect(item.why.length).toBeGreaterThan(0)
      expect(item.hex).toMatch(/^[0-9a-f]{2}( [0-9a-f]{2})*$/)
    }
    expect(file.invalidUtf16.length).toBe(2)
    for (const item of file.invalidUtf16) {
      expect(item.why.length).toBeGreaterThan(0)
      expect(item.codeUnits.length).toBeGreaterThan(0)
    }
  })

  it('holds only well-formed strings, so any strict JSON parser loads it', () => {
    // encodeURIComponent throws on a lone surrogate, independently of the library's own scan.
    const strings: string[] = []
    const walk = (value: unknown): void => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(walk)
      else if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          strings.push(key)
          walk(inner)
        }
      }
    }
    walk(file)
    expect(strings.length).toBeGreaterThan(500)
    for (const text of strings) expect(() => encodeURIComponent(text)).not.toThrow()
    expect([...fileText].every((c) => c.charCodeAt(0) < 128)).toBe(true)
  })

  it('writes the id -0 as the JSON literal, which hashes as the id 0', () => {
    expect(fileText).toContain('{"id":-0,')
    const negativeZero = file.cases.filter((c) => Object.is(c.id, -0))
    expect(negativeZero.length).toBe(1)
    const zero = file.cases.find(
      (c) =>
        Object.is(c.id, 0) &&
        c.seed === negativeZero[0]?.seed &&
        c.splits.join() === negativeZero[0]?.splits.join(),
    )
    expect(zero).toBeDefined()
    expect(negativeZero[0]?.digest).toBe(zero?.digest)
    expect(negativeZero[0]?.bucket).toBe(zero?.bucket)
    expect(negativeZero[0]?.variation).toBe(zero?.variation)
  })

  it('holds the worked examples', () => {
    const find = (id: unknown, seed: number, first = 5000) =>
      file.cases.find((c) => c.seed === seed && c.id === id && c.splits[0] === first)
    expect(find('alice', 17)).toMatchObject({ digest: 3475542790, bucket: 8092 })
    expect(find('alice', 2903771455)).toMatchObject({ digest: 1131351749, bucket: 2634 })
    const uuid = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    expect(find(uuid, 17)).toMatchObject({ digest: 692517310, bucket: 1612 })
    expect(find(uuid, 2903771455)).toMatchObject({ digest: 1528890027, bucket: 3559 })
    expect(find('user-6565', 17)).toMatchObject({ bucket: 5000, variation: 'treatment' })
    expect(find('user-6565', 17, 5001)).toMatchObject({ digest: 2147872130, variation: 'control' })
  })

  it('covers the named seeds and the splits percentages cannot express', () => {
    const seeds = new Set(file.cases.map((c) => c.seed))
    for (const seed of [0, 1, 17, 299, 2 ** 31, 4294967295]) expect(seeds).toContain(seed)
    const tables = new Set(file.cases.map((c) => c.splits.join('/')))
    for (const table of ['5001/4999', '3334/3333/3333', '101/9899', '10000/0']) {
      expect(tables).toContain(table)
    }
  })

  it('is regenerated byte for byte by the generator', () => {
    expect(generateVectorsText() === fileText).toBe(true)
  })
})

describe('our implementation against the vectors', () => {
  it('assign(), the public function, passes every case and refuses every invalid id', () => {
    expect(runVectors(file, library())).toEqual([])
  })

  it('getVariation, the path a request takes, passes every case and refuses every invalid id', () => {
    expect(runVectors(file, served())).toEqual([])
  })

  it('the reference the mutants change passes too, so each mutant differs in one place only', () => {
    expect(runVectors(file, implementation())).toEqual([])
  })

  const mutants: [string, Variant][] = [
    ['seed 0 instead of the experiment seed', { ignoreSeed: true }],
    ['the seed as text before the id', { seedInKey: true }],
    ['the digest modulo 10,000 instead of scaled', { modulo: true }],
    ['the digest with its top bit flipped', { xorDigest: true }],
    ['the digest read as signed', { signed: true }],
    ['a number hashed as "123.0" style text', { numberText: (n) => `${n}.0` }],
    ['the scan reading ranges inclusive at the end', { inclusiveEnd: true }],
  ]
  it.each(mutants)('changing one thing makes the vectors fail: %s', (_name, variant) => {
    expect(runVectors(file, implementation(variant)).length).toBeGreaterThan(0)
  })

  it('fails an implementation that accepts an id it must refuse', () => {
    const lax: Implementation = (id, seed, arms, splits) => {
      const real = implementation()(id, seed, arms, splits)
      return real === 'invalid' ? { digest: 0, bucket: 0, variation: 'control' } : real
    }
    expect(runVectors(file, lax).some((m) => m.section === 'invalid')).toBe(true)
  })

  it('fails an implementation that repairs a lone surrogate instead of refusing it', () => {
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g
    const repairing: Implementation = (id, seed, arms, splits) =>
      implementation()(typeof id === 'string' ? id.replace(lone, '\ufffd') : id, seed, arms, splits)
    const found = runVectors(file, repairing)
    expect(found.length).toBe(2)
    expect(found.every((m) => m.section === 'invalidUtf16')).toBe(true)
  })
})

describe('the ids that are bytes but not well-formed UTF-8', () => {
  // A JavaScript string is UTF-16 text, so these bytes have no string form: the only way to make a
  // string from them is a lossy decode, which replaces them with U+FFFD. A strict decode must throw
  // for every entry, which proves that no JavaScript caller can hand the library these ids intact.
  // ignoreBOM keeps a leading byte-order mark: by default the decoder drops it, so a JavaScript
  // caller would hash a different string than a byte-level port does for the valid id U+FEFF + text.
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const bytesOf = (hex: string) => Uint8Array.from(hex.split(' ').map((b) => parseInt(b, 16)))

  it.each(file.invalidUtf8.map((item) => [item.hex, item.why] as const))(
    'has no string form: %s (%s)',
    (hex) => {
      expect(() => strict.decode(bytesOf(hex))).toThrow(TypeError)
    },
  )

  it('round-trips every string id of the cases through a strict decode', () => {
    const ids = file.cases.map((c) => c.id).filter((id): id is string => typeof id === 'string')
    expect(ids.length).toBeGreaterThan(100)
    for (const id of ids) expect(strict.decode(encoder.encode(id))).toBe(id)
  })

  it('is distinguished from a lossy decode, which would turn each into a valid id', () => {
    const lossy = new TextDecoder('utf-8')
    for (const item of file.invalidUtf8) {
      expect(normalizeId(lossy.decode(bytesOf(item.hex))).ok).toBe(true)
    }
  })
})

describe('the published uniformity bound', () => {
  const block = file.uniformity
  const seeds = { seedA: block.seedA, seedB: block.seedB }
  const idSets = {
    stringIds: Array.from(
      { length: block.stringIds.count },
      (_, i) => `user-${block.stringIds.first + i}`,
    ),
    integerIds: Array.from(
      { length: block.integerIds.count },
      (_, i) => block.integerIds.first + i,
    ),
  }
  const armsFor = (splits: readonly number[]) =>
    splits.length === 2
      ? ['control', 'treatment']
      : ['control', ...splits.slice(1).map((_, i) => `variant-${i + 1}`)]
  const table = (seed: number, splits: readonly number[]) => ({
    seed,
    algorithmVersion: 2,
    table: countsToRanges(armsFor(splits), splits),
  })
  const critical = (df: number) => block.criticalValues[String(df)] as number

  it('publishes the id sets and seeds the checks below use', () => {
    expect(block.requiredForCompatibility).toBe(false)
    expect(block.significance).toBe(0.001)
    expect(block.seedA).not.toBe(block.seedB)
    expect(idSets.stringIds.at(-1)).toBe(`user-${block.stringIds.last}`)
    expect(idSets.integerIds.at(-1)).toBe(block.integerIds.last)
    expect(Object.keys(block.criticalValues).sort()).toEqual(['1', '2', '4'])
  })

  it.each(block.goodnessOfFit.checks)(
    'goodness of fit stays below the critical value: $ids $seed $splits',
    (check) => {
      const ids = idSets[check.ids]
      const arms = armsFor(check.splits)
      const observed = armCounts(table(seeds[check.seed], check.splits), arms, ids)
      const statistic = goodnessOfFit(observed, check.splits)
      expect(statistic, `observed ${observed.join(',')}`).toBeLessThan(critical(arms.length - 1))
    },
  )

  it.each(block.independence.checks)(
    'independence stays below the critical value: $ids $firstSeed/$secondSeed $splits',
    (check) => {
      const arms = armsFor(check.splits)
      const { statistic, df } = independence(
        table(seeds[check.firstSeed], check.splits),
        table(seeds[check.secondSeed], check.splits),
        arms,
        idSets[check.ids],
      )
      expect(statistic).toBeLessThan(critical(df))
    },
  )
})
