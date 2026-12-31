import type { Command } from './commands/command.js'

/** The text `--help` prints. */
export function usageText(commands: readonly Command[]): string {
  const lefts = commands.map(
    (command) => `openchameleon ${command.name}${command.usage === '' ? '' : ` ${command.usage}`}`,
  )
  // The summaries start two spaces after the longest command, however long a command grows.
  const width = Math.max(...lefts.map((left) => left.length)) + 2
  const lines = commands.map(
    (command, i) => `  ${(lefts[i] ?? '').padEnd(width)}${command.summary}`,
  )
  return [
    'usage: openchameleon <command> [arguments] [options]',
    '',
    'commands:',
    ...lines,
    '',
    'options:',
    '  --config <path>        the config file (default: openchameleon.config.json in this folder)',
    '  --env <name>           the environment of the config file (required when it has several)',
    '  --bucket <name>        the bucket, for a one-off command with no config file',
    '  --endpoint <url>       an S3-compatible store (R2, MinIO, a local store)',
    '  --prefix <path>        where in the bucket the documents live',
    '  --operator <name>      the name recorded in the history by commands that change experiments',
    '                         (without it, OPENCHAMELEON_OPERATOR)',
    '  --label <text>         the new label, for update with no file',
    '  --note <key=value>     create, update: a note about the experiment (repeatable); on update the',
    '                         notes given replace all, with no file',
    '  --clear-notes          update: remove every note',
    '  --default <file.json>  validate, create, update, explain: the value your code passes as default,',
    '                         to check payloads as a server does',
    '  --state <state>        show: only experiments that are live, draft, stopped or archived',
    '  --search <text>        show: only experiments whose name or label contains the text (any case)',
    '  --yes                  skip the confirmation of a change that affects a live experiment or deletes',
    '  --json                 print machine-readable results, errors, help and version (show with an',
    '                         experiment, --state or --search: the document with only those experiments)',
    '  --from-bucket <name>   import: the old aws-chameleon bucket to read (it is never written)',
    '  --from-prefix <path>   import: where in the old bucket its folders live',
    "  --from-region <name>   import: the old bucket's region",
    '  --from-endpoint <url>  import: an S3-compatible store that holds the old data',
    '  --from-dir <folder>    import: a local copy of the old bucket (made with aws s3 sync)',
    '  --defaults <file>      import: instance name to the value the app served when getVariation returned null',
    '  --map <path>           import: write the old-to-new names to <path>.json and <path>.csv',
    '  --apply                import: create the documents (without it, a dry run)',
    '  --only <old instance>  import: move only this instance, leaving the rest for later (repeatable);',
    '                         --map then adds to the map that is there',
    '  --skip <what>          import: leave out an <old instance>, or one <old instance>/<old name-id> (repeatable)',
    '  --check-ids <file>     import: one id per line; compare the old arm and payloads with the new ones',
    '  --custom-validate <old instance>',
    '                         import: the application passes its own validate for it, so payloads need',
    '                         not have the shape of the default (repeatable)',
    '  -h, --help             print this help',
    '  -v, --version          print the version',
    '',
    'exit codes: 0 ok, 1 refused, 2 conflict, 3 not found, 4 store unusable, 64 wrong usage',
    '',
  ].join('\n')
}
