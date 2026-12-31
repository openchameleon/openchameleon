# Security policy

How to report a vulnerability in OpenChameleon, which versions get fixes, and what is and is not in scope.

> **Status:** release 0.3.1; this policy applies to `main` and to the latest release.

- [Reporting a vulnerability](#reporting-a-vulnerability)
- [Supported versions](#supported-versions)
- [What is in scope](#what-is-in-scope)
- [What is out of scope](#what-is-out-of-scope)
- [What the library cannot prove](#what-the-library-cannot-prove)

## Reporting a vulnerability

Report a suspected vulnerability **privately**, through GitHub's private vulnerability reporting: on this repository's
**Security** tab, choose **Report a vulnerability**
([open a draft advisory](https://github.com/openchameleon/openchameleon/security/advisories/new)). Never open a public
issue, pull request or discussion for a security report, and do not post a proof of concept anywhere public before a fix
ships.

Include what lets us reproduce it:

- the package and version (`openchameleon`, `@openchameleon/s3` or `@openchameleon/cli`) and the Node.js version;
- the storage adapter in use;
- what an attacker needs to be able to do (supply an id, write a stored document, read the bucket) and what they gain;
- the smallest input or call sequence that shows it, and what you expected instead.

We aim to give you a first answer within 3 working days and an assessment within 10.

Good-faith research is welcome: test against your own buckets and keys, stay within what is needed to show the issue, do
not read or keep other people's data, and report privately.

## Supported versions

OpenChameleon is pre-1.0 and has no long-term-support branch. **Only the latest 0.x release receives security fixes**,
together with `main`; a fix lands on `main` and ships in the next release.

| Version                 | Security fixes                    |
| ----------------------- | --------------------------------- |
| The `main` branch       | yes                               |
| The latest 0.x release  | yes                               |
| Any earlier 0.x release | no: upgrade to the latest release |

The policy for releases after 1.0 will be written here when 1.0 is released.

## What is in scope

These are the guarantees the code makes, each of which a report can show to be false (verified in the package READMEs and
code; the tests named there hold them):

- **Stored bytes are untrusted.** A document read from storage is parsed safely: it is capped in size
  (`maxDocumentBytes`, 1 MiB by default) and in payload values across its locales (`maxLocaleValues`, 500,000 by
  default), must be UTF-8 JSON, and must satisfy every rule of the document format before any of it is used. The names
  `__proto__`, `constructor` and `prototype` are refused at any depth, so a stored document cannot pollute a
  prototype. A document that breaks a rule is refused and never served. A way for stored bytes to crash the process,
  exhaust memory beyond the cap, run code or change what other documents serve is a vulnerability.
- **Ids and payloads are never logged.** Log lines, `error` events and alert events carry names, codes and counts, not
  the id of a user, not a payload, not a locale and not a note. The one event that carries an id is the exposure event, by
  design: it goes to your `onExposure` function, or back to your code from `peekVariation`, and nowhere else, and it never
  carries a payload or a locale. A path that writes an id
  or a payload to a log line, an error message or an event argument that is not meant to carry it is a vulnerability.
- **An adapter owns its prefix.** The library hands an adapter keys relative to its root, and the library never learns the
  prefix, so no log line or event carries one. A path that escapes an adapter's root through a key the library
  built is a vulnerability.
- **The file adapter never follows a link.** A symbolic link or any other file that is not a regular file is skipped and
  reported, never read through, so a link cannot make the adapter read outside its folder.
- **The published packages** are built in CI and carry what the repository holds: a package that contains a credential, a
  private path or a file the repository does not hold is a vulnerability.

## What is out of scope

These are not vulnerabilities in OpenChameleon. They are stated here so a report does not turn on them.

- **Controlling an id.** Assignment is deterministic and public, so whoever controls an id controls the arm. An application
  takes ids from its own authenticated identity, never from a field the request supplies; that is a deployment choice.
- **Someone who can write your bucket or your experiment folder.** They can change what is served by design. Permissions on
  the store are what protect it; [the usage guide](guide/usage.md) shows the least-privilege policies.
- **Settings you choose.** A refresh interval, a document size cap or a payload you make large or slow is configuration.
- **A vulnerability in a cloud provider's service or SDK**, or in a development-only dependency that no published package
  installs. Report those upstream.
- **Findings with no attacker capability**: a crash or wrong answer reachable only by a caller who already holds your
  credentials and the process itself.

If you are unsure whether something is in scope, report it privately; we would rather read it.

## What the library cannot prove

**Who changed a document.** The `operator` in an experiment's history is whatever the writer passed, unchecked, and
anyone who can write the bucket can rewrite the history along with the document. Ask the store instead: turn on bucket
versioning, which keeps each earlier version of a document, and record access with AWS CloudTrail data events for S3,
which name the identity behind each write (S3 server access logs do too, but AWS does not promise that they are complete). Neither is on until you turn it on.
