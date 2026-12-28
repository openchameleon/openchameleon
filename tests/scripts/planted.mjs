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
/** A private document that carries no number. */
export const DECISION_LOG = 'DECI' + 'SIONS.md'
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

export const AWS_SESSION_KEY = 'AS' + 'IA' + '1234567890ABCDEF'
export const GITHUB_PAT = 'github' + '_pat_' + 'abcdefghij_0123456789AB'
export const SLACK_TOKEN = 'xox' + 'b-' + '1234567890-abcdefghij'
export const ARMORED_KEY_HEADER = ['-----BEGIN PGP PRIVATE', 'KEY BLOCK-----'].join(' ')
export const NPMRC_TOKEN = '//registry.npmjs.org/:_auth' + 'Token=abcd1234efgh5678'
export const NPMRC_PASSWORD = '_pass' + 'word=hunter22'

/** An absolute home path. */
export const HOME_PATH = '/' + 'Users' + '/someone/projects/thing.ts:1'
