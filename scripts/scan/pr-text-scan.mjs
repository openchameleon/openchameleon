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
 * commits are those in `BASE_SHA..HEAD_SHA` in the current folder, listed with `git rev-list` and read whole
 * with `git cat-file --batch`: message, author and committer of each.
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

/** The one trailer GitHub writes into a Dependabot commit whose address the email rule refuses. */
const BOT_TRAILER = 'Signed-off-by: dependabot[bot] <support@github.com>'
const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: /

/**
 * Removes the exact line `Signed-off-by: dependabot[bot] <support@github.com>`, which GitHub writes into a
 * Dependabot commit and which the email rule would otherwise refuse (the bot's other addresses are per-user
 * noreply addresses, which the rule already allows). Only inside the message's final trailer block: the last
 * paragraph, after at least one other paragraph, when every line of it is a `Name: value` trailer. The whole line
 * must match, name and address, so the bot's name with another address, the line anywhere else in a message, and
 * any other trailer are scanned as written. Line endings may be `\n` or `\r\n`.
 */
export function withoutBotTrailers(message) {
  const lines = message.split(/\r?\n/)
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  let start = end
  while (start > 0 && lines[start - 1].trim() !== '') start--
  if (start === 0 || start === end) return message
  const block = lines.slice(start, end)
  if (!block.every((line) => TRAILER_LINE.test(line)) || !block.includes(BOT_TRAILER))
    return message
  return [...lines.slice(0, start), ...block.filter((line) => line !== BOT_TRAILER)].join('\n')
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
      text: withoutBotTrailers(`${c.messageHeadline ?? ''}\n\n${c.messageBody ?? ''}`),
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
const IDENTITY = /^(author|committer) (.*) <([^<>\n]*)> \d+ [+-]\d{4}$/gm

/**
 * Parse one commit object as git stores it: header lines, a blank line, then the message exactly as written. The
 * message is taken from the object itself, so a NUL byte in it cuts nothing. A commit with no author or no
 * committer line throws: a scan that skipped what it could not read would read as clean.
 */
export function parseCommit(sha, raw) {
  const at = raw.indexOf('\n\n')
  const headers = at < 0 ? raw : raw.slice(0, at)
  const ids = {}
  for (const [, role, name, email] of headers.matchAll(IDENTITY)) ids[role] ??= { name, email }
  if (!COMMIT_ID.test(sha) || !ids.author || !ids.committer)
    throw new Error('a commit object could not be read')
  return {
    sha,
    authorName: ids.author.name,
    authorEmail: ids.author.email,
    committerName: ids.committer.name,
    committerEmail: ids.committer.email,
    message: at < 0 ? '' : raw.slice(at + 2),
  }
}

/** Split `git cat-file --batch` output (`<sha> commit <size>`, the object, a newline) into commits. */
export function parseCommitBatch(buf) {
  const out = []
  let pos = 0
  while (pos < buf.length) {
    const eol = buf.indexOf(0x0a, pos)
    const head =
      eol < 0 ? null : /^([0-9a-f]+) commit (\d+)$/.exec(buf.subarray(pos, eol).toString('latin1'))
    if (!head) throw new Error('a commit object could not be read')
    const size = Number(head[2])
    const body = buf.subarray(eol + 1, eol + 1 + size)
    if (body.length !== size) throw new Error('a commit object could not be read')
    out.push(parseCommit(head[1], body.toString('utf8')))
    pos = eol + 1 + size + 1
  }
  return out
}

/**
 * The commits `BASE..HEAD`: the pull request's own, and those a merge brought in through its second parent. An
 * empty range throws: a pull request always has a commit, so none means the two ids are wrong.
 */
export function readCommits(base, head, cwd = process.cwd()) {
  if (!COMMIT_ID.test(base) || !COMMIT_ID.test(head))
    throw new Error('BASE_SHA and HEAD_SHA must each be a full commit id')
  const run = (args, input) =>
    execFileSync('git', args, {
      cwd,
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  const ids = run(['rev-list', `${base}..${head}`])
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
  if (ids.length === 0) throw new Error('BASE_SHA..HEAD_SHA holds no commit')
  const commits = parseCommitBatch(run(['cat-file', '--batch'], `${ids.join('\n')}\n`))
  if (commits.length !== ids.length) throw new Error('a commit object could not be read')
  return commits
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
