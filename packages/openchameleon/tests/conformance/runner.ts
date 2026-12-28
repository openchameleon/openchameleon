/** One case of the vectors file. */
export interface VectorCase {
  readonly id: unknown
  readonly seed: number
  readonly arms: readonly string[]
  readonly splits: readonly number[]
  readonly digest: number
  readonly bucket: number
  readonly variation: string
}

/** One id that must never be bucketed. */
export interface InvalidVector {
  readonly id: unknown
  readonly why: string
}

/** One id given as UTF-16 code units, which must never be bucketed. */
export interface InvalidUtf16Vector {
  readonly codeUnits: readonly number[]
  readonly why: string
}

/** One id given as bytes that are not well-formed UTF-8, written as hex pairs. */
export interface InvalidUtf8Vector {
  readonly hex: string
  readonly why: string
}

/** One goodness-of-fit row of the uniformity block. */
export interface GoodnessOfFitCheck {
  readonly ids: 'stringIds' | 'integerIds'
  readonly seed: 'seedA' | 'seedB'
  readonly splits: readonly number[]
}

/** One independence row of the uniformity block. */
export interface IndependenceCheck {
  readonly ids: 'stringIds' | 'integerIds'
  readonly firstSeed: 'seedA' | 'seedB'
  readonly secondSeed: 'seedA' | 'seedB'
  readonly splits: readonly number[]
}

/** The published statistical inputs. */
export interface UniformityBlock {
  readonly requiredForCompatibility: boolean
  readonly significance: number
  readonly seedA: number
  readonly seedB: number
  readonly stringIds: {
    readonly pattern: string
    readonly first: number
    readonly last: number
    readonly count: number
  }
  readonly integerIds: { readonly first: number; readonly last: number; readonly count: number }
  readonly goodnessOfFit: { readonly checks: readonly GoodnessOfFitCheck[] }
  readonly independence: { readonly checks: readonly IndependenceCheck[] }
  readonly criticalValues: Readonly<Record<string, number>>
}

/** The parsed vectors file. */
export interface VectorsFile {
  readonly specVersion: number
  readonly algorithmVersion: number
  readonly uniformity: UniformityBlock
  readonly cases: readonly VectorCase[]
  readonly invalid: readonly InvalidVector[]
  readonly invalidUtf16: readonly InvalidUtf16Vector[]
  readonly invalidUtf8: readonly InvalidUtf8Vector[]
}

/** What an implementation returns for a valid id. */
export interface Placement {
  readonly digest: number
  readonly bucket: number
  readonly variation: string
}

/**
 * The implementation under test: from an id (any JSON value), a seed, the arm names (control first)
 * and the stored bucket counts to the digest, bucket and arm, or `'invalid'` for an id that must
 * not be bucketed.
 */
export type Implementation = (
  id: unknown,
  seed: number,
  arms: readonly string[],
  splits: readonly number[],
) => Placement | 'invalid'

/** One disagreement between the file and the implementation. */
export interface Mismatch {
  readonly section: 'cases' | 'invalid' | 'invalidUtf16'
  readonly index: number
  readonly id: unknown
  readonly seed: number
  readonly field: 'digest' | 'bucket' | 'variation' | 'refused' | 'accepted'
  readonly expected: unknown
  readonly actual: unknown
}

/** Run every case and every invalid id (including the ones given as code units) through an implementation; return each disagreement. */
export function runVectors(file: VectorsFile, implementation: Implementation): Mismatch[] {
  const mismatches: Mismatch[] = []
  file.cases.forEach((c, index) => {
    const actual = implementation(c.id, c.seed, c.arms, c.splits)
    if (actual === 'invalid') {
      mismatches.push({
        section: 'cases',
        index,
        id: c.id,
        seed: c.seed,
        field: 'refused',
        expected: 'a placement',
        actual,
      })
      return
    }
    for (const field of ['digest', 'bucket', 'variation'] as const) {
      if (actual[field] !== c[field]) {
        mismatches.push({
          section: 'cases',
          index,
          id: c.id,
          seed: c.seed,
          field,
          expected: c[field],
          actual: actual[field],
        })
      }
    }
  })
  const seed = file.cases[0]?.seed ?? 0
  file.invalid.forEach((item, index) => {
    const actual = implementation(item.id, seed, ['control', 'treatment'], [5000, 5000])
    if (actual !== 'invalid') {
      mismatches.push({
        section: 'invalid',
        index,
        id: item.id,
        seed,
        field: 'accepted',
        expected: 'invalid',
        actual,
      })
    }
  })
  file.invalidUtf16.forEach((item, index) => {
    const id = String.fromCharCode(...item.codeUnits)
    const actual = implementation(id, seed, ['control', 'treatment'], [5000, 5000])
    if (actual !== 'invalid') {
      mismatches.push({
        section: 'invalidUtf16',
        index,
        id,
        seed,
        field: 'accepted',
        expected: 'invalid',
        actual,
      })
    }
  })
  return mismatches
}
