// A child process for the two-writer test: it runs a compare-and-set loop on one counter document
// through its own file adapter, then reports how many increments it made and how often it retried.
import { file } from '../../src/storage/file-adapter.js'

const [dir, name, count] = process.argv.slice(2)
if (dir === undefined || name === undefined || count === undefined) throw new Error('bad arguments')

const adapter = file({ dir })
const key = `${name}.json`
const maxBytes = 1024
let done = 0
let conflicts = 0

while (done < Number(count)) {
  const read = await adapter.read(key, { maxBytes })
  if (!read.ok || read.status !== 'found') throw new Error(`read failed: ${JSON.stringify(read)}`)
  const counter = (JSON.parse(new TextDecoder().decode(read.bytes)) as { counter: number }).counter
  const written = await adapter.write(
    key,
    new TextEncoder().encode(JSON.stringify({ counter: counter + 1 })),
    read.version,
  )
  if (written.ok) done += 1
  else if (written.kind === 'conflict') conflicts += 1
  else throw new Error(`write failed: ${written.kind}`)
}
process.send?.({ done, conflicts })
