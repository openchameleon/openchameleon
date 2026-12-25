/** Whole-number percentages for `arms` arms, the extra points going to the first arms. */
export function equalSplits(arms: number): number[] {
  const each = Math.floor(100 / arms)
  const extra = 100 - each * arms
  return Array.from({ length: arms }, (_, i) => each + (i < extra ? 1 : 0))
}
