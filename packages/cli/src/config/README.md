# config

Finds out which store a command talks to: reads the config file, picks the environment, applies the
flags, and refuses what must not be there. One file, `load.ts`.

Status: built; living.

```text
 --config <path> | ./openchameleon.config.json ──► read + JSON.parse ──► refuse credential fields
                                                                          refuse unknown fields
                                                                                  │
 --env <name> ──► one environment (required when the file has several) ◄──────────┘
                                   │
 --bucket --endpoint --prefix ─────┴─► override its fields ──► Target { bucket, prefix, region?, endpoint? }
                                                          └──► warnings (a non-HTTPS endpoint that is not local)
```

## Table of contents

- [What it does](#what-it-does)
- [What it stores](#what-it-stores)
- [Errors](#errors)
- [Tests](#tests)

## What it does

- `resolveTarget(flags, cwd)` returns `{ target, warnings }`. `target` is what `createStorage`
  needs; `warnings` is advice for stderr.
- With a file, `--env` is required when the file has more than one environment, unnecessary with one,
  and an error when it names an environment the file lacks (the error lists the ones it has).
  Environment names are looked up with `Object.hasOwn`, so `--env constructor` finds nothing.
- With no file, `--bucket` is required and `--env` is an error; `--endpoint` and `--prefix` are
  optional. The default file is looked for only when `--config` is absent; a `--config` path that is
  missing is an error, a missing default file is not.
- Flags override the chosen environment's `bucket`, `endpoint` and `prefix`. The region has no flag.
- **Credentials are refused.** Any key, at any depth, that normalizes (lower case, `-` and `_`
  removed) to something containing `secret`, `accesskey`, `token`, `password`, `credential` or
  `apikey` makes the file unacceptable. The message names the dotted path of the field and never
  the value. An environment's own name is not checked, so an environment called `secret-sandbox`
  is fine. Credentials come from the AWS SDK's usual sources only.
- Unknown fields (top level or in an environment) are refused, so a typo is an error.
- **An endpoint is read as a URL and refused when it is not a plain one.** A malformed URL, a scheme other than
  `http:` or `https:`, and a URL with a user name or password are usage errors. These are checked on the endpoint in
  use (the flag's, else the chosen environment's); a user name or password is also refused in the `endpoint` of every
  other environment in the file. No message repeats the text it was given (a mistyped endpoint can hold a password and
  an error goes to logs), and the HTTPS warning names only the URL's origin: scheme, host and port, never a path, query
  or fragment. An `http:` endpoint that is not `localhost`, `127.0.0.1`, `[::1]` or `*.localhost` gets that warning,
  never an error.

## What it stores

Nothing. It reads one file and keeps no state.

## Errors

Every problem is a `UsageError` (exit code 64; `USAGE` in `--json`):

| Message starts with                                                                     | Cause                                                 |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `cannot read the config file`                                                           | `--config` points at a file that cannot be read       |
| `the config file ... is not valid JSON`                                                 | the file does not parse                               |
| `the config file ... must not hold credentials`                                         | a credential-looking field; the field's path is named |
| `the config file ... must hold a JSON object`                                           | the file is an array, a string, ...                   |
| `unknown field ...`                                                                     | a field the format does not have                      |
| `... needs an 'environments' object`                                                    | no environments, or an empty map                      |
| `environment ... must be an object` / `needs a 'bucket'` / `field ... must be a string` | a malformed environment                               |
| `no environment ... : it has ...`                                                       | `--env` names an environment the file lacks           |
| `... environments, so --env is required: ...`                                           | several environments and no `--env`                   |
| `--env needs a config file ...`                                                         | `--env` with no file                                  |
| `no config file found ...`                                                              | no file and no `--bucket`                             |
| `the endpoint is not a valid URL`                                                       | a malformed endpoint (the text is not repeated)       |
| `the endpoint must not hold a user name or password ...`                                | userinfo in the flag's URL                            |
| `the endpoint of environment ... must not hold a user name or password ...`             | userinfo in an environment's endpoint                 |
| `the endpoint must be an https:// or http:// URL`                                       | any other scheme                                      |

## Tests

`tests/config/load.test.ts`: one environment, several with and without `--env`, `--config`, flags
without a file, flags over a file, every credential spelling, every malformed shape, the HTTPS
advice (origin only), and an endpoint that holds a user name or password (flag, chosen and
unchosen environment, malformed: the secret appears in no message). Each test names the rule it proves.
