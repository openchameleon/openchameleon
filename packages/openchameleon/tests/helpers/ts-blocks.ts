/** Every `ts` block of a Markdown page under one `###` heading, up to the next heading, in order. */
export function tsBlocksUnder(page: string, heading: string): string[] {
  const lines = page.split('\n')
  const start = lines.findIndex((line) => line.trim() === `### ${heading}`)
  if (start < 0) throw new Error(`the page has no "### ${heading}" heading`)
  const blocks: string[] = []
  let block: string[] | undefined
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(line)) break
    if (block === undefined) {
      if (/^```ts\s*$/.test(line)) block = []
    } else if (/^```\s*$/.test(line)) {
      blocks.push(`${block.join('\n')}\n`)
      block = undefined
    } else block.push(line)
  }
  if (block !== undefined) throw new Error(`a \`\`\`ts fence under "${heading}" is never closed`)
  return blocks
}
