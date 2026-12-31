/**
 * The advice that differs with `--only`. A full import may be started again under another prefix;
 * with `--only` the instances moved before are served from this one, so no advice may leave it.
 * Everything that depends on the mode is here.
 */

export interface Wording {
  /** Puts first what comes before any advice: with `--only`, that a moved instance is left alone. */
  readonly unlessServed: (advice: string) => string
  /** What to do about a document that is in the way; `mayBeAnothers` when it may not be this one's. */
  readonly instead: (instance: string, mayBeAnothers: boolean) => string
  /** The same for an experiment that changed since it was imported, which `replace` puts right. */
  readonly changed: (replace: string, instance: string, mayBeAnothers: boolean) => string
  /** A first choice, before others, where leaving the prefix is one. */
  readonly orNewPrefix: string
  /** The command that stops an experiment of the new store. */
  readonly deactivate: (instance: string, experiment: string) => string
  /** How to go on with everything but the instance that has to stay. */
  readonly theRest: (offer: string) => string
  /** What to do with an instance the application does not use. */
  readonly unused: (offer: string) => string
  /** What becomes of the users of a live experiment that is left out. */
  readonly leftOutUsers: string
  readonly leftOutHeading: string
}

type Commands = Pick<Wording, 'deactivate'>

const full = (commands: Commands): Wording => ({
  ...commands,
  unlessServed: (advice) => advice,
  instead: () => 'import into a new empty prefix',
  changed: (replace) => `import into a new empty prefix, or replace it in place: ${replace}`,
  orNewPrefix: 'import into a new empty prefix, or ',
  theRest: (offer) => `${offer} imports the rest; keep that instance on the old library`,
  unused: (offer) => `leave it out with ${offer}`,
  leftOutUsers: 'its users get the default',
  leftOutHeading: 'live experiments left out with --skip: their users will get the default',
})

const KEEP =
  'keep the prefix: other instances are served from it. Leave this instance on the old library'

const oneAtATimeWording = (commands: Commands, store: string): Wording => {
  const instead: Wording['instead'] = (instance, mayBeAnothers) =>
    mayBeAnothers
      ? KEEP
      : `${KEEP}; once no server reads it here, look at it (openchameleon show ${instance}${store}) and keep a copy of its file, then delete its document and run again: every experiment in that document goes, those created in the new store too, with its history`
  return {
    ...commands,
    unlessServed: (advice) =>
      `if your application already serves this instance from the new store, do nothing: the new store is right. Otherwise ${advice}`,
    instead,
    changed: (_, instance, mayBeAnothers) => instead(instance, mayBeAnothers),
    orNewPrefix: '',
    theRest: () => 'run --only for the other instances; keep that instance on the old library',
    unused: () => 'do not name it in --only',
    leftOutUsers: "it stays on the old library while it is not on your application's list",
    leftOutHeading:
      "live experiments left out with --skip: their instance stays on the old library while it is not on your application's list",
  }
}

/** `store` is the flags that say which store the run's documents go to, as they were typed. */
export function wordingFor(oneAtATime: boolean, store = ''): Wording {
  const commands: Commands = {
    deactivate: (instance, experiment) =>
      `openchameleon deactivate ${instance} ${experiment}${store}`,
  }
  return oneAtATime ? oneAtATimeWording(commands, store) : full(commands)
}
