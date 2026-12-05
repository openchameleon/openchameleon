/**
 * The text the leak rules flag, built at run time. The rules in scripts/verify-tarballs.mjs flag credentials,
 * private-tree paths, citations and addresses; a test file that wrote one out whole would trip the same rules
 * when the repository itself is scanned. Each value here is assembled from parts that no rule matches on
 * its own, and every test that needs a planted value imports it from this one place.
 */

/** The word that names the private tree, and the folder and documents inside it. */
export const TREE = 'intern' + 'al'
export const FOLDER = `docs/${TREE}`
export const PLANNING_DOC = 'PR' + 'D.md'
export const LOG_DOC = 'DECISION' + 'S.md'
/** A numbered planning document name, `<two digits>-<CAPITALS>`. */
export const numbered = (digits, name) => `${digits}-${name}`
/** The word for the owner's private rules document. */
export const RULES_DOC = 'hand' + 'book'

/** An address, written so the text before and after the at sign is never contiguous in this source. */
export const mail = (user, host) => `${user}@${host}`
export const WORK_EMAIL = mail('me', 'corp-zz.io')

/** The old owner's repository URL. */
export const OLD_OWNER_URL = ['https://github.com/', 'sharvil', 'k/', 'open', 'chameleon'].join('')

/** An internal citation: a keyword and its number. */
export const cite = (word, rest) => `${word} ${rest}`

/** Credentials, each a prefix and a body that no rule matches apart. */
export const KEY_HEADER = ['-----BEGIN RSA PRIVATE', 'KEY-----'].join(' ')
export const AWS_KEY = 'AKIA' + '1234567890ABCDEF'
export const NPM_TOKEN = 'npm_' + 'abcdefghijklmnopqrstuvwxyz0123456789'
export const GITHUB_TOKEN = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwxyz0123456789'

/** An absolute home path. */
export const HOME_PATH = '/' + 'Users' + '/someone/projects/thing.ts:1'

/**
 * Wordings that claim the packages are unreleased, keyed by the rule that must catch each, and lines that
 * must not trip any rule. Assembled from parts so this file does not trip the rules it tests.
 */
const NR = 'not ' + 'released'
export const UNRELEASED = {
  'says unreleased': `Status: ${NR} yet. These guides describe main.`,
  'says unpublished': 'The package it belongs to has ' + 'not been ' + 'published yet.',
  'says nothing is on npm': 'the packages are ' + 'not on npm' + ' yet',
  'says nothing to install': 'so there is ' + 'nothing to install' + ' from npm today',
  'says npm holds a placeholder': 'the name on npm holds a ' + 'placeholder with' + ' no code',
  'says install from source': 'so ' + 'install from' + ' this repository',
  'pre-release status': '**Status: 🌱 ' + 'Pre-release.** The library exists',
  'says the release is still to come':
    'Run it once ' + 'before the first' + ' release, then pin it',
  'says the release is still to come (second wording)': 'Once ' + 'released, any change raises it',
  'says the release is still to come (third wording)':
    'Once the first ' + 'version is' + ' released, a change raises it',
  'pre-release version': '> **Pre-' + 'release (`0.0' + '.0`).** The name is reserved',
}
export const RELEASED_OK = [
  '**Status: first public release, 0.1.0.** The packages are on npm.',
  'Pre-release versions (`0.2.0-beta.1`) are marked on the GitHub Release.',
  'verify refuses a tag whose version is already on npm, and publish starts only after the approval',
  'a private package is intentionally not published',
  'a placeholder; it also silences the warning',
  'After the first release, in the order the work is expected to come:',
  'Version 1.0.0 is released when a production application has moved',
  'Run it before relying on a new adapter, and pin the image tag that passed.',
  'the old bucket is read-only and nothing is released early',
]
