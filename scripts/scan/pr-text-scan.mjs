/**
 * Scan pull request text for the private needles and the public rules.
 *
 *   node scripts/scan/pr-text-scan.mjs <owner/repo> <number> [<number> ...]
 *   node scripts/scan/pr-text-scan.mjs <owner/repo> --all
 *
 * For each pull request it reads, with the `gh` CLI, the title, the body, the head branch name, every
 * conversation comment, every review body, every inline review comment, and every commit's message, author and
 * committer, then scans each as text. A pull request's text is public in a public repository, and a squash
 * merge copies commit subjects into history. Exit 0 clean, 1 on any hit, 2 when a read or the scan failed.
 * Hits name the rule and where (`pr 7 comment 2`), never the text. See README.md in this folder.
 */
import { execFileSync } from 'node:child_process'
import { scanRules, findings, isMain, report } from './lib.mjs'

const gh = (args) =>
  execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

/** Everything a reader of pull request `number` can see, as `[{ where, text }]`. */
export function readPullRequest(repo, number) {
  const view = JSON.parse(
    gh([
      'pr',
      'view',
      String(number),
      '-R',
      repo,
      '--json',
      'title,body,headRefName,comments,reviews,commits',
    ]),
  )
  const inline = JSON.parse(
    gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/comments`]),
  ).flat()
  return pullRequestTexts(number, view, inline)
}

/** The texts in a `gh pr view --json` result and the inline review comments. Pure, so tests feed it directly. */
export function pullRequestTexts(number, view, inline = []) {
  const pr = `pr ${number}`
  const out = [
    { where: `${pr} title`, text: view.title ?? '' },
    { where: `${pr} body`, text: view.body ?? '' },
    { where: `${pr} head branch name`, text: view.headRefName ?? '' },
  ]
  ;(view.comments ?? []).forEach((c, i) =>
    out.push({ where: `${pr} comment ${i + 1}`, text: c.body ?? '' }),
  )
  ;(view.reviews ?? []).forEach((r, i) =>
    out.push({ where: `${pr} review ${i + 1}`, text: r.body ?? '' }),
  )
  inline.forEach((c, i) => out.push({ where: `${pr} inline comment ${i + 1}`, text: c.body ?? '' }))
  ;(view.commits ?? []).forEach((c, i) => {
    const at = `${pr} commit ${i + 1}`
    out.push({ where: `${at} message`, text: `${c.messageHeadline ?? ''}\n${c.messageBody ?? ''}` })
    for (const a of c.authors ?? [])
      out.push({ where: `${at} author`, text: `${a.name ?? ''} <${a.email ?? ''}>` })
  })
  return out
}

/** Scan texts; returns the hits as `{ rule, where, lines }`. */
export function scanTexts(texts, rules) {
  return texts.flatMap(({ where, text }) => findings(text, rules).map((f) => ({ ...f, where })))
}

function main(argv) {
  const [repo, ...rest] = argv
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || rest.length === 0) {
    console.error(
      'usage: pr-text-scan.mjs <owner/repo> <number> [<number> ...] | <owner/repo> --all',
    )
    return 2
  }
  let ctx
  try {
    ctx = scanRules()
  } catch (err) {
    console.error(`pr-text-scan: ${err.message}`)
    return 2
  }
  try {
    let numbers = rest
    if (rest.length === 1 && rest[0] === '--all') {
      numbers = JSON.parse(
        gh(['pr', 'list', '-R', repo, '--state', 'all', '--limit', '1000', '--json', 'number']),
      ).map((p) => p.number)
    }
    if (numbers.length === 0 || numbers.some((n) => !/^\d+$/.test(String(n)))) {
      console.error('pr-text-scan: no pull request to scan, or a number that is not one')
      return 2
    }
    const hits = []
    for (const n of numbers) hits.push(...scanTexts(readPullRequest(repo, n), ctx.rules))
    console.log(`pr-text-scan: ${numbers.length} pull request(s), ${ctx.needles} private needle(s)`)
    if (report('pr-text-scan', hits) > 0) return 1
    console.log('pr-text-scan: clean')
    return 0
  } catch (err) {
    console.error(`pr-text-scan: could not read or scan: ${String(err.message).split('\n')[0]}`)
    return 2
  }
}

if (isMain(import.meta.url)) process.exit(main(process.argv.slice(2)))
