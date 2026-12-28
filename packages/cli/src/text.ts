/**
 * A character that can rewrite or hide what a terminal or a line of text shows: a control character
 * (C0, DEL and C1, which includes the one-character CSI), a line or paragraph separator, a
 * bidirectional control, a zero-width character, a byte order mark, a tag character, any other Unicode
 * format character (`\p{Cf}`, such as a soft hyphen or a word joiner) or any variation selector
 * (`\p{Variation_Selector}`, the Mongolian free variation selectors included). The library refuses
 * the first kind in a label or an operator but not the others. Not covered: invisible letters that
 * are not format characters, such as U+034F, U+3164 and U+FFA0.
 */
/* The control characters are the point of this pattern. */
/* eslint-disable no-control-regex */
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff\u{e0000}-\u{e007f}\p{Cf}\p{Variation_Selector}]/gu
/* eslint-enable no-control-regex */

/** Text that came from a document or a flag, made safe to print: each unsafe character becomes `?`. */
export function safe(text: string): string {
  return text.replace(UNSAFE, '?')
}

/** Every UTF-16 code unit of `text` as a JSON escape: one for most characters, two for an astral one. */
function escapeUnits(text: string): string {
  return Array.from(
    { length: text.length },
    (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`,
  ).join('')
}

/**
 * A value as the JSON the CLI prints, indented by two spaces. `JSON.stringify` escapes the C0
 * controls inside strings (the only raw one left is the line break of the indentation, which stays);
 * every other character that {@link safe} replaces is written as a `\uXXXX` escape here, so the text
 * still parses back to the same value and nothing in it can drive a terminal.
 */
export function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(UNSAFE, (match) =>
    match.charCodeAt(0) <= 0x1f ? match : escapeUnits(match),
  )
}

/** Rows of cells as lines with every column padded to its widest cell; the last column is not padded. */
export function columns(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = []
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length)
    })
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd(),
  )
}

/** A typed word as a message may show it: not when it could hold a credential. */
export function quoted(word: string, shown: string = word): string {
  return /=|@|:\/\//.test(word) ? '(not shown)' : `'${shown}'`
}
