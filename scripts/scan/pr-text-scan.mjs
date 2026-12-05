/**
 * Scan pull request text for the private needles and the public rules, in two modes.
 *
 *   node scripts/scan/pr-text-scan.mjs <owner/repo> <number> [<number> ...]
 *   node scripts/scan/pr-text-scan.mjs <owner/repo> --all
 *   PR_TITLE=... PR_BODY=... PR_BRANCH=... BASE_SHA=... HEAD_SHA=... node scripts/scan/pr-text-scan.mjs --env
 *
 * By number: for each pull request it reads, with the `gh` CLI, the title, the body, the head branch name, every
 * conversation comment, every review body, every inline review comment, and every commit's message, author and
 * committer, then scans each as text. A pull request's text is public in a public repository, and a squash
 * merge copies commit subjects into history.
 *
 * `--env` (the pull request workflow): the title, body and branch name come from the environment, and the
 * commits are those of `git log BASE_SHA..HEAD_SHA` in the current folder: message, author and committer of each.
 * It reads no comment or review (those can be written after the check runs) and needs no `gh`.
 *
 * Exit 0 clean, 1 on any hit, 2 when a read or the scan failed. Hits name the rule and where (`pr 7 comment 2`,
 * `commit 3f9a1c07d2 message`), never the text. See README.md in this folder.
 */
import { execFileSync } from 'node:child_process'
import { scanRules, findings, isMain, report } from './lib.mjs'

const gh = (args) =>
  execFileSync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

/**
 * A trailer GitHub itself writes into a dependency bot's commit (`Signed-off-by: dependabot[bot] <...>`, the same
 * for `renovate` and `github-actions`) holds the bot's own address, which is not ours to leak. Removed from a
 * commit message before it is scanned; any other trailer, bot or not, is scanned as written.
 */
export function withoutBotTrailers(message) {
  return message.replace(
    /^(?:Signed-off-by|Co-authored-by):[ \t]*(?:dependabot|renovate|github-actions)\[bot\][ \t]*<[^<>\n]*>[ \t]*$\n?/gim,
    '',
  )
}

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
    out.push({
      where: `${at} message`,
      text: withoutBotTrailers(`${c.messageHeadline ?? ''}\n${c.messageBody ?? ''}`),
    })
    for (const a of c.authors ?? [])
      out.push({ where: `${at} author`, text: `${a.name ?? ''} <${a.email ?? ''}>` })
  })
  return out
}

/** Scan texts; returns the hits as `{ rule, where, lines }`. */
export function scanTexts(texts, rules) {
  return texts.flatMap(({ where, text }) => findings(text, rules).map((f) => ({ ...f, where })))
}

/** The commit ids `--env` hands to git: hex only, so an id can never read as an option. */
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const FIELD = '\u001f'

/**
 * Parse the output of `git log -z --format=%H<US>%an<US>%ae<US>%cn<US>%ce<US>%B` (`<US>` is the unit separator).
 * The message is last, so a message that holds a separator itself still parses. A record that does not have
 * the five fields throws: a scan that skipped a commit it could not read would read as clean.
 */
export function parseCommits(raw) {
  return raw
    .split('\0')
    .filter((record) => record !== '')
    .map((record) => {
      const parts = record.split(FIELD)
      if (parts.length < 6 || !COMMIT_ID.test(parts[0])) {
        throw new Error('a commit record from git log could not be read')
      }
      const [sha, authorName, authorEmail, committerName, committerEmail, ...message] = parts
      return {
        sha,
        authorName,
        authorEmail,
        committerName,
        committerEmail,
        message: message.join(FIELD),
      }
    })
}

/** The commits `BASE..HEAD`: the pull request's own, and those a merge brought in through its second parent. */
export function readCommits(base, head, cwd = process.cwd()) {
  if (!COMMIT_ID.test(base) || !COMMIT_ID.test(head))
    throw new Error('BASE_SHA and HEAD_SHA must each be a full commit id')
  const format = ['%H', '%an', '%ae', '%cn', '%ce', '%B'].join('%x1f')
  return parseCommits(
    execFileSync('git', ['log', '-z', `--format=${format}`, `${base}..${head}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
}

/**
 * The texts of `--env` mode: the title, body and branch name from `env`, then each commit's message, author and
 * committer. Pure, so tests feed it directly. Throws when a required input is missing: the title, the branch
 * name, `BASE_SHA` and `HEAD_SHA` must be non-empty, and `PR_BODY` must be set (an empty body is allowed).
 */
export function environmentTexts(env, commits) {
  const missing = ['PR_TITLE', 'PR_BRANCH', 'BASE_SHA', 'HEAD_SHA'].filter(
    (name) => (env[name] ?? '') === '',
  )
  if (env.PR_BODY === undefined) missing.push('PR_BODY')
  if (missing.length > 0) throw new Error(`missing input: ${missing.join(', ')}`)
  const out = [
    { where: 'pull request title', text: env.PR_TITLE },
    { where: 'pull request body', text: env.PR_BODY },
    { where: 'pull request head branch name', text: env.PR_BRANCH },
  ]
  for (const c of commits) {
    const at = `commit ${c.sha.slice(0, 10)}`
    out.push(
      { where: `${at} message`, text: withoutBotTrailers(c.message) },
      { where: `${at} author`, text: `${c.authorName} <${c.authorEmail}>` },
      { where: `${at} committer`, text: `${c.committerName} <${c.committerEmail}>` },
    )
  }
  return out
}

/** `--env` mode. `REQUIRE_NEEDLES=true` makes the private needles mandatory (exit 2 without them). */
function mainEnv(env) {
  const require = env.REQUIRE_NEEDLES === 'true'
  let ctx
  try {
    ctx = scanRules({ require })
  } catch (err) {
    console.error(`pr-text-scan: ${err.message}`)
    return 2
  }
  try {
    const missing = ['BASE_SHA', 'HEAD_SHA'].filter((name) => (env[name] ?? '') === '')
    if (missing.length > 0) throw new Error(`missing input: ${missing.join(', ')}`)
    const commits = readCommits(env.BASE_SHA, env.HEAD_SHA)
    const texts = environmentTexts(env, commits)
    if (ctx.needles === 0) {
      console.log(
        'pr-text-scan: no private needles supplied (a fork or a dependency bot gets no secret): ' +
          'the private names are NOT checked, only the public rules',
      )
    }
    console.log(
      `pr-text-scan: pull request text and ${commits.length} commit(s), ${ctx.needles} private needle(s)`,
    )
    if (report('pr-text-scan', scanTexts(texts, ctx.rules)) > 0) return 1
    console.log('pr-text-scan: clean')
    return 0
  } catch (err) {
    console.error(`pr-text-scan: could not read or scan: ${String(err.message).split('\n')[0]}`)
    return 2
  }
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--env') return mainEnv(process.env)
  const [repo, ...rest] = argv
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || rest.length === 0) {
    console.error(
      'usage: pr-text-scan.mjs <owner/repo> <number> [<number> ...] | <owner/repo> --all | --env',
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
