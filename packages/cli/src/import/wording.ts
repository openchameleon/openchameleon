/**
 * The advice that differs with `--only`. A full import may be started again under another prefix;
 * with `--only` the instances moved before are served from this one, so no advice may leave it.
 * Everything that depends on the mode is here.
 */

export interface Wording {
  /** What to do about a document that is in the way; `mayBeAnothers` when it may not be this one's. */
  readonly instead: (mayBeAnothers: boolean) => string
  /** The same for an experiment that changed since it was imported, which `replace` puts right. */
  readonly changed: (replace: string, mayBeAnothers: boolean) => string
  /** A first choice, before others, where leaving the prefix is one. */
  readonly orNewPrefix: string
  /** Where to make a change to the old data. */
  readonly editedCopy: string
  readonly importCopy: string
  /** How to go on with everything but the instance that has to stay. */
  readonly theRest: (offer: string) => string
  /** What to do with an instance the application does not use. */
  readonly unused: (offer: string) => string
  /** What becomes of the users of a live experiment that is left out. */
  readonly leftOutUsers: string
  readonly leftOutHeading: string
  /** The one way to change old data that always works. */
  readonly wayForward: string
}

const wayForward = (andMap: string): string =>
  `to change anything old: copy the old bucket to a folder (on a disk that keeps upper and lower case), edit the copy, and import it with --from-dir${andMap}; the old store stays as it is`

const FULL: Wording = {
  instead: () => 'import into a new empty prefix',
  changed: (replace) => `import into a new empty prefix, or replace it in place: ${replace}`,
  orNewPrefix: 'import into a new empty prefix, or ',
  editedCopy: 'in a copy of the old bucket imported with --from-dir',
  importCopy: 'import that with --from-dir',
  theRest: (offer) => `${offer} imports the rest; keep that instance on the old library`,
  unused: (offer) => `leave it out with ${offer}`,
  leftOutUsers: 'its users get the default',
  leftOutHeading: 'live experiments left out with --skip: their users will get the default',
  wayForward: wayForward(''),
}

const KEEP =
  'keep the prefix: other instances are served from it. Leave this instance on the old library'

const inTheWay = (mayBeAnothers: boolean): string =>
  mayBeAnothers
    ? KEEP
    : `${KEEP}; once no server reads it here, delete its document and run again (its history there is lost)`

const ONE_AT_A_TIME: Wording = {
  instead: inTheWay,
  changed: (_, mayBeAnothers) => inTheWay(mayBeAnothers),
  orNewPrefix: '',
  editedCopy: 'in a copy of the old bucket imported with --from-dir and a new --map name',
  importCopy: 'import that with --from-dir and a new --map name',
  theRest: () => 'run --only for the other instances; keep that instance on the old library',
  unused: () => 'do not name it in --only',
  leftOutUsers: "it stays on the old library while it is not on your application's list",
  leftOutHeading:
    "live experiments left out with --skip: their instance stays on the old library while it is not on your application's list",
  wayForward: wayForward(' and a new --map name'),
}

export const wordingFor = (oneAtATime: boolean): Wording => (oneAtATime ? ONE_AT_A_TIME : FULL)
