# How an id becomes a variation

> **Purpose:** the specification of OpenChameleon's assignment, written so that someone can port it to another language and prove
> the port agrees with this library.
> **Scope:** the key, the hash, the salt, the id rule, the split table and the bucket rule, and the conformance vectors that check
> a port. Not covered: exposure records, storage and the API of any library.
> **Status:** first public release, 0.1.0. Every statement here was read in the code of `packages/openchameleon/src/core/` or in the
> conformance folder, and the vectors were run against it. The algorithm is version 1. A change that can move any id to a
> different arm is a new algorithm version with its own vectors, never an edit to version 1.
> **How to read the claims:** "verified in code" means read in the source on `main`; a figure is labelled measured, derived or
> expected.

## Table of contents

- [The algorithm in one picture](#the-algorithm-in-one-picture)
- [The key](#the-key)
- [The hash](#the-hash)
- [The salt](#the-salt)
- [The id rule](#the-id-rule)
- [The split table and the bucket](#the-split-table-and-the-bucket)
- [A port, step by step](#a-port-step-by-step)
- [The conformance vectors](#the-conformance-vectors)
- [Storage adapters](#storage-adapters)

## The algorithm in one picture

Derived from `bucketFor` and `assign` in `packages/openchameleon/src/core/` (verified in code), with the values of the first
vector case (measured by running the vectors):

```
 id            "user-42"                       a string is used exactly as given
   │
   ▼  key = salt + ":" + id
 key           "0123456789abcdef0123456789abcdef:user-42"
   │
   ▼  MurmurHash3 x86 32-bit, seed 0, over the UTF-8 bytes of the key, read as unsigned
 digest        982143694
   │
   ▼  digest mod 10,000
 bucket        3694
   │
   ▼  splits [5000, 5000]  ->  [0, 5000) control, [5000, 10000) treatment
 variation     control
```

Assignment is a pure function: no I/O, no clock, no randomness and no stored state. The same id, salt and split table give the
same variation in every process, on every machine, in every language that passes the vectors.

## The key

The key is the salt, a colon (`:`, U+003A), then the id, exactly as given, as one string. The salt never contains a colon, so the
key can be read back in only one way even when the id contains one. Nothing is added: no experiment name, no instance name, no
version tag and no length prefix.

## The hash

MurmurHash3, x86 variant, 32-bit output, seed 0, over the bytes of the key encoded as UTF-8. The digest is read as an unsigned
32-bit integer (0 to 4,294,967,295). It is synchronous, needs no dependency and is short to port; the reference implementation is
in [`hash.ts`](../packages/openchameleon/src/core/hash.ts) and a standalone Python version, written from the algorithm text and not
from the TypeScript, is in
[`reference.py`](../packages/openchameleon/tests/conformance/reference.py).

A port should check its hash first against public MurmurHash3 x86 32-bit values before it runs the vectors: the empty input with
seed 0 gives 0, the empty input with seed 1 gives `0x514E28B7`, `"test"` with seed 0 gives `0xBA6BD213` and `"Hello, world!"` with
seed 0 gives `0xC0363E43` (verified: `reference.py` checks these first).

## The salt

Every experiment has its own salt: 128 random bits written as 32 lowercase hexadecimal characters (`[0-9a-f]{32}`). It is drawn
when the experiment is created (verified in code: 16 random bytes from the platform's cryptographic generator, written as hex) and
stored in the experiment's document. A document whose salt is not exactly that shape is refused when it is read.

- The salt never changes for the life of the experiment, so revising a payload moves nobody.
- A new experiment draws a fresh salt, so users are drawn independently of every other experiment. There is no caller-supplied
  seed and no instance-wide seed.
- A new experiment that continues an earlier one, by naming it with `continueFrom`, copies the earlier experiment's salt on
  purpose, so everyone keeps their arm; a salt is never given by hand together with `continueFrom`.

A port that only assigns reads the salt from the stored document and never draws one. A port that creates experiments draws it
the same way.

## The id rule

The id is the stable identifier of one unit: a user, an account, a device or a session. It is used exactly as given:

- **A string** is hashed as it is: no trimming, no case folding and no Unicode normalization. `"é"` as one code point and as `e`
  plus a combining accent are two different ids and hash differently. A NUL in the middle, a tab, a newline, a no-break space and a
  leading byte-order mark are all ordinary characters of the id, and the key is built and hashed by length, never by a function
  that stops at a NUL.
- **A safe integer** (from -(2^53 - 1) to 2^53 - 1) is converted to its base-10 digits (`123` becomes `"123"`), so a service with
  integer ids and one with string ids agree. Any other number (a fraction, an infinity, `NaN`, an integer a double cannot hold
  exactly) is invalid. The text of a negative zero is `0`.
- **Anything else** (a boolean, `null`, an object, an array, `undefined`) is invalid.
- **An empty string** is invalid. There is no default bucket.
- **A string that is not well-formed Unicode** is invalid, because it has no UTF-8 form: a string holding a lone UTF-16 surrogate,
  and, in a language whose strings are bytes, a byte string that is not well-formed UTF-8 as RFC 3629 defines it (an overlong
  encoding, a surrogate code point encoded in UTF-8, a byte `c0`, `c1` or `f5` to `ff`, a truncated sequence, a stray continuation
  byte, a code point above U+10FFFF). It is never repaired, never replaced with U+FFFD and never hashed as given. NUL, the
  byte-order mark, noncharacters such as U+FFFE and U+FFFF, and U+10FFFF are well-formed, so they are valid ids.
- **An id longer than 256 UTF-8 bytes** (bytes, not characters) is invalid.

An invalid id is never bucketed. In this library `getVariation` does not throw for one: it serves the default, records no exposure
and writes an `INVALID_ID` log line; the assignment function returns an invalid result with a reason (`NOT_A_STRING_OR_NUMBER`,
`UNSAFE_NUMBER`, `EMPTY`, `NOT_WELL_FORMED` or `TOO_LONG`). How a port reports a refusal is its own choice; the vectors only
require that it does not return a bucket.

Because assignment is deterministic and the algorithm is public, whoever controls an id controls the arm. An application takes it
from its own authenticated identity, never from a field the request supplies, and hashes an email or other personal data in its
own code before it is an id.

## The split table and the bucket

There are 10,000 buckets, numbered 0 to 9,999: `bucket = digest mod 10,000`.

A split table is a list of arms in a fixed order, control first, each with a count of buckets. The counts are stored, one per arm,
and sum to exactly 10,000 (an arm may have a count of 0). A caller gives whole-number percentages that sum to 100, and each becomes
`percentage x 100` buckets. The ranges are cumulative and half-open: with counts `[3300, 3300, 3400]` the ranges are `[0, 3300)`,
`[3300, 6600)` and `[6600, 10000)`. The arm whose range holds the bucket is the variation (`start <= bucket < end`); a count of 0
gives an empty range that no bucket falls in. The scan is in declared order and returns the first range that holds the bucket.

Because the counts always cover all 10,000 buckets, every valid id is assigned to an arm in version 1. The library's scan can
also answer "unassigned" (no range holds the bucket), which is never treated as control; no stored document produces it today, so
the vectors have no such case.

Changing the split table or the arms of a live experiment moves users between arms, so the library refuses it: that is a new
experiment.

## A port, step by step

Pseudocode of everything a port needs (the order is the order of the checks):

```text
assign(id, salt, arms, counts):
    text = idToString(id)                 # the id rule above; invalid -> refuse and stop
    key = salt + ":" + text
    digest = murmur3_x86_32(utf8(key), seed = 0)        # unsigned
    bucket = digest mod 10000
    start = 0
    for each (arm, count) in order of (arms, counts):
        if start <= bucket < start + count: return arm
        start = start + count
    return unassigned                     # cannot happen when counts sum to 10000
```

## The conformance vectors

The vectors are a machine-readable file of expected results and the tools that check them. They live in the repository, in
[`packages/openchameleon/tests/conformance/`](../packages/openchameleon/tests/conformance/README.md); they are not part of the
npm package.

| File                                                                                             | What it is                                                                              |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| [`assignment-vectors.json`](../packages/openchameleon/tests/conformance/assignment-vectors.json) | the published file: version 1 of the vectors for algorithm 1                            |
| [`reference.py`](../packages/openchameleon/tests/conformance/reference.py)                       | a standalone Python 3 implementation (standard library only) that checks the whole file |
| [`runner.ts`](../packages/openchameleon/tests/conformance/runner.ts)                             | the same check for JavaScript implementations                                           |
| [`README.md`](../packages/openchameleon/tests/conformance/README.md)                             | every field of the file, the steps a port runs, and the optional uniformity checks      |

The file has 347 `cases` (measured: counted in the file), each with an `id`, a `salt`, the `arms`, the `splits`, the expected
`digest`, `bucket` and `variation`; ten `invalid` ids; two `invalidUtf16` ids given as UTF-16 code units; and seventeen
`invalidUtf8` ids given as hex bytes. The cases cover ids used exactly as given, integer ids, every key length modulo four, ids of
exactly 256 bytes, digests above and below 2^31, and the bucket on each side of every range edge. A port passes when it reproduces
every digest, bucket and variation and refuses every invalid id; there is no partial pass. An implementation that does not pass
may not claim to be compatible.

To run them from a checkout (Python 3 and no other dependency for the first command):

```bash
python3 -I packages/openchameleon/tests/conformance/reference.py packages/openchameleon/tests/conformance/assignment-vectors.json
```

`pnpm check:vectors` runs the same command, and `pnpm test` runs the TypeScript test that checks the library against the file and
checks that the generator reproduces the file byte for byte. A port in another language reads the JSON file, follows the steps in
the conformance README ("Running the vectors in another language") and reports every disagreement. The file's `specVersion`
is the version of the file; any change to a published vector raises it.

The file also carries an optional statistical block (a goodness-of-fit and an independence check, at significance 0.001); it is
published so anyone can check the algorithm's distribution, and it is not part of a compatibility claim.

## Storage adapters

This guide covers assignment only. A storage adapter, the thing that keeps the experiment documents, is a separate seam with its
own contract and its own conformance kit, each described once in its module README:

- the contract, the document layout and the rules an adapter follows: [the storage module README](../packages/openchameleon/src/storage/README.md);
- the adapter kit, the conformance suite every adapter must pass: [the testing module README](../packages/openchameleon/src/testing/README.md);
- the two adapters that exist: [`@openchameleon/s3`](../packages/s3/README.md) and the file adapter in
  [`openchameleon`](../packages/openchameleon/README.md).
