/**
 * Verify, from the registry itself, that a release actually landed.
 *
 * A green run is not proof. A publish step can exit 0 having published less than it claims, and a `publish`
 * job that only reports success says nothing about what a consumer can now install. So this asserts three
 * things against the registry, not against the log:
 *   1. the set of packages the publish job reports is exactly the set the workflow declares
 *      (`PUBLISHED_PACKAGES`);
 *   2. every one of them is really resolvable at that exact version;
 *   3. every one of them carries a provenance attestation, the whole point of the tokenless pipeline, and
 *      silently absent if the publish job ever loses `id-token: write` or runs on a self-hosted runner.
 *
 * It runs in the `github-release` job, after the publish and before the Release is created, so a Release is
 * never created for a version the registry cannot serve. That job holds no publish identity, and this script
 * only reads the public registry.
 *
 * It reads registry.npmjs.org directly rather than `npm view`, which reads a replica that lags for minutes
 * after a publish and would report a successful release as missing. The registry is still a CDN, so a
 * bounded retry absorbs propagation before the check is allowed to fail.
 *
 * It checks the version's metadata, not its tarball: right after `latest` moves, the `.tgz` URL can still 404
 * for minutes. An install test that runs after this must poll the tarball URL first.
 *
 * Usage: node scripts/verify-published.mjs '<published packages JSON>' '<expected space-separated names>'
 */
import { pathToFileURL } from 'node:url'

/**
 * Compare what the run says it published against the names the workflow declares. Returns a problem string, or
 * null when they agree.
 *
 * An EMPTY expected list is itself a failure. This script's whole thesis is "a green run is not proof", and
 * `[] vs []` compares equal — so asked to prove nothing, it would prove nothing and exit 0. The declared list
 * arrives through an environment variable: unset it and the last line of defense goes quiet with no signal.
 * A guard must fail closed when its input vanishes.
 */
export function compareSets(published, expectedNames) {
  const want = (expectedNames || '').split(/\s+/).filter(Boolean).sort()
  const got = published.map((p) => p.name).sort()
  if (want.length === 0) {
    return (
      'verify-published: the expected-package list is empty, so there is nothing to verify. That is not a ' +
      'pass — it means the declared package list did not reach this step. Refusing to report success.'
    )
  }
  if (want.join(' ') !== got.join(' ')) {
    return (
      `verify-published: the workflow declares [${want.join(', ')}] but the run reports ` +
      `publishing [${got.join(', ') || '(none)'}].\n` +
      '  An empty list with a green run is the silent-failure shape this check exists for: the publish ' +
      'step can exit 0 having shipped nothing.'
    )
  }
  return null
}

const [publishedJson, expectedNames] = process.argv.slice(2)

// `tests/scripts/release-scripts.test.mjs` imports `compareSets`; only the block below runs
// when this file is invoked directly.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

let published = []
let failed = false
if (isMain) {
  try {
    published = JSON.parse(publishedJson || '[]')
  } catch (err) {
    console.error(`verify-published: publishedPackages was not JSON: ${err.message}`)
    process.exit(1)
  }
  if (!Array.isArray(published)) {
    console.error('verify-published: publishedPackages was not an array')
    process.exit(1)
  }
  const mismatch = compareSets(published, expectedNames)
  if (mismatch) {
    console.error(mismatch)
    failed = true
  }
}

/**
 * Poll the registry for one exact version. The registry is a CDN, and a version just published can answer 404 for
 * more than a minute, so each package gets about five minutes: 25 attempts, 12 seconds apart.
 */
async function resolve(name, version, { attempts = 25, delayMs = 12_000 } = {}) {
  const url = `https://registry.npmjs.org/${name.replaceAll('/', '%2f')}/${version}`
  let last = 'no attempt made'
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } })
      if (res.ok) return await res.json()
      last = `HTTP ${res.status}`
      // A 404 early on is almost certainly propagation; a 5xx is worth retrying too.
    } catch (err) {
      last = err.message
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs))
  }
  return { __error: last }
}

// Every package is polled at once, so the wait is the slowest package's, not the sum of all of them.
const targets = isMain ? published : []
const docs = await Promise.all(targets.map(({ name, version }) => resolve(name, version)))
for (const [index, { name, version }] of targets.entries()) {
  const doc = docs[index]
  if (doc.__error) {
    console.error(
      `verify-published: ${name}@${version} is NOT resolvable on the registry (${doc.__error})`,
    )
    failed = true
    continue
  }
  if (!doc.dist?.attestations) {
    console.error(
      `verify-published: ${name}@${version} published WITHOUT a provenance attestation. Check that the ` +
        'publish job still has `id-token: write` and ran on a GitHub-hosted runner — a self-hosted runner ' +
        'has no OIDC identity to attest to and costs the attestation silently.',
    )
    failed = true
    continue
  }
  console.log(`  ok   ${name}@${version} resolvable, provenance attested`)
}

if (isMain) process.exit(failed ? 1 : 0)
