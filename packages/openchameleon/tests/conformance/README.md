# Conformance vectors

A machine-readable file of expected assignments, a generator that writes it, and a runner that checks
an implementation against it.

**Purpose.** Assigning an id to an experiment arm must give the same answer in every language and
every tool. These vectors are the compatibility test: an implementation that reproduces every one of
them is taken to agree with this library on how an id becomes a bucket and an arm. An implementation
that does not may not claim compatibility.

**Scope.** The id, the seed, the hash, the bucket and the arm. Not covered: exposure records, storage
and the public API of any library.

**Status.** Version 2 of the vectors (`specVersion` 2) for assignment algorithm 2, used from release 0.3.0 on.
Only this library runs them so far; ports to other languages are expected to run the same file.

**How the expected values were made.** The values in `cases` are computed by this library's own code.
`reference.py`, a Python 3 program with no dependencies, written from the algorithm text and this
README and not from this library's code, reproduces every digest, bucket and arm, refuses every
invalid id, rejects every ill-formed UTF-8 byte string, and is run on every check (`pnpm check:vectors`). A port in another language may read it
as a second reference.

## Table of contents

- [What is in this folder](#what-is-in-this-folder)
- [How an id becomes an arm](#how-an-id-becomes-an-arm)
- [The file, field by field](#the-file-field-by-field)
- [Running the vectors in another language](#running-the-vectors-in-another-language)
- [Lone surrogates](#lone-surrogates)
- [Bytes that are not well-formed UTF-8](#bytes-that-are-not-well-formed-utf-8)
- [The uniformity tolerance](#the-uniformity-tolerance)
- [Regenerating the file](#regenerating-the-file)
- [Versions](#versions)
- [How the checks prove themselves](#how-the-checks-prove-themselves)

## What is in this folder

```
tests/conformance/
├── assignment-vectors.json   the published file (plain ASCII, well-formed Unicode, one case per line)
├── generate.ts               a pure function: returns the file's exact text from fixed inputs
├── runner.ts                 runVectors(file, implementation) -> the list of mismatches
│                             (for JavaScript implementations; other languages follow the steps below)
├── reference.py              a standalone Python 3 implementation that checks the whole file
├── conformance.test.ts       the checks: the library passes, regeneration is byte-identical,
│                             a changed implementation fails, and the invalid byte strings do not decode
└── README.md                 this file
```

The generator decides every byte: key order, indentation, one case per line, escapes for every
non-ASCII character, and a final newline. The file is excluded from the formatter for that reason.

## How an id becomes an arm

```
 id                    "user-42"           (a string is used exactly as given;
 seed                  2903771455           a safe integer becomes its decimal digits)
   │
   ▼  MurmurHash3 x86 32-bit over the id's UTF-8 bytes, started from the seed, read as unsigned
 digest                2128225779
   │
   ▼  floor(digest × 10,000 / 2^32), which is (digest × 10,000) >> 32 in 64-bit integers
 bucket                4955
   │
   ▼  splits [5000, 5000] -> ranges [0, 5000) and [5000, 10000), first the control
 arm                   control            (bucket 4955 is in [0, 5000))
```

The same seed with the integer `123` (or the string `"123"`, which is the same id) gives digest
2046922256, bucket 4765, arm `control`.

## The file, field by field

| Field                      | Meaning                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `specVersion`              | The version of this file. Any change to the published vectors raises it (see Versions).                                                                                                        |
| `algorithmVersion`         | The assignment algorithm the vectors describe. A different algorithm is a different number, and new vectors.                                                                                   |
| `algorithm`                | The algorithm in words: the hash (MurmurHash3 x86 32-bit over the id's UTF-8 bytes, seeded with the experiment's seed, read as unsigned), 10,000 buckets, the bucket formula and the id rules. |
| `uniformity`               | The inputs, formulas and critical values of the optional statistical checks (see below).                                                                                                       |
| `cases`                    | The expected results, below.                                                                                                                                                                   |
| `cases[].id`               | The id, as a JSON string or a JSON integer. Every number is written as a plain integer literal: no decimal point, no exponent.                                                                 |
| `cases[].seed`             | The experiment's seed, a whole number from 0 to 4,294,967,295, written as a plain integer literal.                                                                                             |
| `cases[].arms`             | The arm names, control first.                                                                                                                                                                  |
| `cases[].splits`           | Whole buckets per arm, in the same order, summing to 10,000. A count of 0 is a 0% arm: its range is empty and no bucket falls in it.                                                           |
| `cases[].digest`           | The unsigned 32-bit hash. It lets a port tell a hash error from a bucket or range error.                                                                                                       |
| `cases[].bucket`           | `floor(digest × 10000 / 2^32)`.                                                                                                                                                                |
| `cases[].variation`        | The arm the bucket falls in. Every bucket falls in an arm: there is no unassigned case in version 2.                                                                                           |
| `invalid`                  | Ids that must never be bucketed. An implementation must refuse each one.                                                                                                                       |
| `invalid[].id`             | A JSON value: `""`, `1.5`, 2^53, -2^53, `true`, `null`, an object, an array, a 257-byte string and 129 two-byte characters (258 bytes).                                                        |
| `invalid[].why`            | A short human reason. There are no reason codes: how a library reports a refusal is its own choice.                                                                                            |
| `invalidUtf16`             | Ids given as UTF-16 code units, which must also be refused. See "Lone surrogates".                                                                                                             |
| `invalidUtf16[].codeUnits` | The id's UTF-16 code units, as integers: `[55296]` is a lone high surrogate and `[97, 56320]` is "a" then a lone low surrogate.                                                                |
| `invalidUtf16[].why`       | A short human reason, as for `invalid`.                                                                                                                                                        |
| `invalidUtf8`              | Ids given as bytes that are not well-formed UTF-8, which must also be refused. See "Bytes that are not well-formed UTF-8".                                                                     |
| `invalidUtf8[].hex`        | The id's bytes as lower-case hex pairs separated by single spaces: `"ed a0 80"` is the three bytes `ed`, `a0`, `80`.                                                                           |
| `invalidUtf8[].why`        | A short human reason, as for `invalid`.                                                                                                                                                        |

What the cases cover: the worked examples; ids used exactly as given (padding, case, colons, a tab, a
newline, a carriage return, a no-break space, a NUL in the middle of the text, an upper-case non-ASCII
letter, the precomposed and the decomposed form of the same letter, which hash differently, CJK, a
four-byte emoji, an id that looks like a hex key, and one that is a seed's digits); integer ids written as JSON numbers; id lengths in every residue
modulo four bytes, and ids of exactly 256 bytes; digests above and below 2^31; for several split
tables, including counts that are not whole percentages (`[5001, 4999]`, `[3334, 3333, 3333]`, `[101, 9899]`,
`[10000, 0]`), the bucket on each side of every range edge (including a 0% control and a 0% middle arm), with
the ids that were found by searching `edge-0`, `edge-1`, ... recorded in the file; the seeds 0, 1, 17, 299, 2^31 and 4,294,967,295, each with a
UUID, `alice` and `user-6565`; one id whose digest is just below a bucket edge, which an implementation that
scales by 2^32 - 1 in place of 2^32 puts in the next bucket and the other arm (about one id in 860,000 shows that
slip, derived by counting the digests); and a bulk set over five seeds, including 0 and 4,294,967,295.

One case has the id `-0`, written as that JSON literal in the file's text. An implementation treats it
as the id `0` and expects the digest, bucket and arm of `0` with the same seed and splits. JSON text can
tell `-0` from `0`: a port whose parser reads it as a float and formats that float as `"-0"` hashes the
wrong string, and this case catches it.

## Running the vectors in another language

1. Read the file as UTF-8 JSON and check `specVersion` is one you support.
2. For each entry of `cases`:
   1. Turn `id` into a string: a string is used as is; an integer becomes its decimal digits (`123`
      becomes `"123"`). The file writes every numeric id as a plain integer literal, and by the id rule
      a number is judged by its value: a port whose JSON parser yields a floating-point number must
      still treat `123` as the integer 123 and `123.0` style text must never reach the hash.
      A string is never trimmed, case-folded or normalized, and may hold a NUL, so a port must not
      hand the id to a function that stops at the first NUL byte.
   2. Encode that string as UTF-8 and hash the bytes with MurmurHash3 x86 32-bit, passing the case's
      `seed` as the hash seed. Read the result as an unsigned integer. It must equal `digest`.
   3. `(digest * 10000) >> 32`, computed with a 64-bit product (or `floor(digest * 10000 / 2^32)` in
      double precision, which is exact), must equal `bucket`.
   4. Turn `splits` into half-open ranges by a running total: with `[3300, 3300, 3400]` the ranges are
      `[0, 3300)`, `[3300, 6600)` and `[6600, 10000)`. The arm whose range holds the bucket, taken from
      `arms` in the same position, must equal `variation`.
3. For each entry of `invalid`, your implementation must refuse the id (an error value, an exception,
   whatever your library does), and must not return a bucket. In a typed port whose API cannot take
   `true`, `null`, an object or an array, an id that the runner's conversion refuses counts as refused.
   Then do the same for `invalidUtf16` as described under "Lone surrogates", and for `invalidUtf8` as
   described under "Bytes that are not well-formed UTF-8".
4. Report every disagreement. Passing means no disagreement at all.
5. Optional: run the statistical checks of the uniformity block (see below). They are not part of
   passing.

Worked example, first case: id `"user-42"`, seed 2903771455, arms `["control", "treatment"]`,
splits `[5000, 5000]`. MurmurHash3 of the seven bytes of `user-42` from that seed is 2128225779;
`(2128225779 × 10000) >> 32` is 4955; the range `[0, 5000)` holds it, so the arm is `control`.

The id rules a port needs for `invalid`: a string must not be empty, must not hold a lone UTF-16
surrogate and, in a language whose strings are bytes, must be well-formed UTF-8 (neither has a
UTF-8 form to hash), and must be at most 256 UTF-8 bytes (bytes, not characters); a number
must be an integer from -(2^53 - 1) to 2^53 - 1; nothing else is an id.

## Lone surrogates

Every string in the file is well-formed Unicode, so any strict JSON parser loads it. A lone surrogate
cannot be written in well-formed JSON text, so the ids that hold one are in `invalidUtf16` as lists of
UTF-16 code units: `[55296]` (a lone high surrogate) and `[97, 56320]` ("a", then a lone low
surrogate).

- A language whose strings can hold a lone surrogate builds each id from its code units, passes it to
  the implementation, and must refuse it. That includes the UTF-16 languages (JavaScript, Java, C#,
  Kotlin, Dart) and Python 3, whose `str` holds them too: build the id with
  `b"".join(u.to_bytes(2, "little") for u in units).decode("utf-16-le", "surrogatepass")`, as
  `reference.py` does.
- A language whose strings cannot hold a lone surrogate (Rust's `str`, Swift) reports this section as not
  applicable. It says so rather than skipping it silently. Such a language never meets the case, because a
  string it builds is always well-formed.
- A language whose strings are bytes (Go, Ruby, C, PHP) has no UTF-16 code units, so this section does not
  apply to it either. Its form of a lone surrogate is the UTF-8 byte string `ed a0 80` (U+D800), which is
  in `invalidUtf8`, and it is refused there.

All non-ASCII characters in the file are written as `\uXXXX` escapes, so no editor or tool can
normalize the precomposed and decomposed forms into one.

## Bytes that are not well-formed UTF-8

An id that is not well-formed Unicode is invalid. For a language whose strings are bytes (Go, C, PHP,
Rust's `&[u8]`, Ruby's binary strings), that includes a byte string that is not well-formed UTF-8.
Such an id is refused: never repaired, never replaced with U+FFFD and never hashed as given. JSON
text cannot carry these bytes, so the `invalidUtf8` entries give them as hex pairs, and the entries
are seventeen ill-formed inputs covering these classes:

| Bytes (hex)         | Class                                                               |
| ------------------- | ------------------------------------------------------------------- |
| `ff`                | a byte that never occurs in UTF-8                                   |
| `f5 80 80 80`       | the lead byte `f5`, which never occurs in UTF-8                     |
| `c0 80`             | an overlong encoding of NUL (`c0` is never a lead byte)             |
| `c1 bf`             | an overlong encoding of U+007F (`c1` is never a lead byte)          |
| `e0 80 80`          | an overlong three-byte encoding of NUL                              |
| `f0 80 80 80`       | an overlong four-byte encoding of NUL                               |
| `e0 9f bf`          | an overlong three-byte encoding of U+07FF, which fits in two bytes  |
| `f0 8f bf bf`       | an overlong four-byte encoding of U+FFFF, which fits in three bytes |
| `ed b0 80`          | a lone low surrogate (U+DC00) encoded in UTF-8                      |
| `ed a0 bd ed b8 80` | a surrogate pair as two three-byte sequences (CESU-8)               |
| `ed a0 80`          | the surrogate code point U+D800 encoded in UTF-8                    |
| `f4 90 80 80`       | a code point above U+10FFFF                                         |
| `c3 28`             | a lead byte followed by a byte that is not a continuation byte      |
| `e2 82`             | a three-byte sequence cut off before its last byte                  |
| `f0 9f 98`          | a four-byte sequence cut off before its last byte                   |
| `80`                | a stray continuation byte                                           |
| `75 73 65 72 ff`    | valid ASCII followed by an ill-formed byte, so a prefix is no help  |

"Well-formed" is the definition of RFC 3629 (Unicode's Table 3-7). By it, NUL, the byte-order mark
(`ef bb bf`), noncharacters such as U+FFFE and U+FFFF, and U+10FFFF are well-formed, so they are valid
ids and this rule never refuses them. The `cases` section holds each of them as a string id, so a port
that refuses a noncharacter, strips or refuses a leading byte-order mark, or caps code points at U+10FFFE
fails a vector: `"\ufeffuser-42"`, `"\ufffe"`, `"\uffff"`, `"\u{10ffff}"` and the two ends of the surrogate
range, `"\ud7ff"` and `"\ue000"`, which are valid.

What each runner does with them:

- A port in a byte-string language turns each entry's hex into bytes, passes them to the
  implementation as the id and must refuse it. A port whose strings are always well-formed
  Unicode (JavaScript and the other UTF-16 languages, Rust's `str`, Swift) cannot be handed these
  bytes without first decoding them. It checks that its strict UTF-8 decoder rejects
  each entry, and reports the section as satisfied by that check, saying so. It also checks that the
  same decoder round-trips the UTF-8 bytes of every string id in `cases`.
- `reference.py` decodes each entry with Python's strict UTF-8 decoder and fails if any decodes: its
  rule, written from the spec text, is that a strict decode failure means the id is invalid. It also
  runs the UTF-8 bytes of every string id in `cases` through the same rule and fails if any is refused.
- The TypeScript test cannot pass these bytes to the library, because a JavaScript string holds UTF-16
  text and has no form for them. It proves the JavaScript answer the honest way: for every entry,
  `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })` throws, so no JavaScript caller can make an
  id from these bytes without a lossy decode. `ignoreBOM: true` is needed because the decoder otherwise
  drops a leading byte-order mark, and a JavaScript caller would then hash a different string from a
  byte-level port for the valid id that starts with U+FEFF. It also checks that a lossy decode (which writes U+FFFD) does
  turn each entry into a valid id, which is the repair the rule forbids a byte-level port to make.
  `runVectors` does not run this section; the test does.

## The uniformity tolerance

**The statistical checks are not part of a compatibility claim.** The vectors are the compatibility
test: they are chosen to catch the mistakes a port makes in the seed, the byte encoding, the hash, the
scaling and the scan, and an implementation that passes them is taken to implement the same algorithm,
whose distribution this bound describes. The bound is published so that anyone can check the algorithm
itself, and so that a port can check its own distribution by a second, optional route. Passing the
cases is enough.

The `uniformity` block of the file holds every input of the checks as data:

- `seedA` is 2903771455 and `seedB` is 1180442671.
- `stringIds` are `user-0` to `user-99999` and `integerIds` are the integers 1 to 100,000: each is
  `{ pattern?, first, last, count }` (100,000 ids each), the pattern `user-<n>` being given for strings.
- `goodnessOfFit.checks` lists four checks: seed A over the string ids with the splits `[5000, 5000]`,
  `[3300, 3300, 3400]` and `[1000, 9000]`, and seed A over the integer ids with `[5000, 5000]`.
- `independence.checks` lists two checks over the string ids, seed A against seed B: splits
  `[5000, 5000]` (a 2 by 2 table) and `[3300, 3300, 3400]` (3 by 3).
- `significance` is 0.001, and `criticalValues` gives the Pearson chi-square critical value at that
  significance by degrees of freedom.

Arms are taken in the order of the splits, control first; their names do not matter to the statistic.

**Goodness of fit.** Assign every id with the check's seed and splits, and count `observed[i]`, the ids
in arm `i`. With `N` ids, `expected[i] = N * splits[i] / 10000`. The statistic is the sum over arms of
`(observed[i] - expected[i])^2 / expected[i]`, with `arms - 1` degrees of freedom. An arm with a count
of 0 would have expected 0 and must be left out; none of the published checks has one.

**Independence.** Assign every id under both seeds with the same splits. Build a `k` by `k` table whose
cell `(i, j)` counts the ids in arm `i` under the first seed and arm `j` under the second. With
`N` ids, `expected(i, j) = rowTotal(i) * columnTotal(j) / N`. The statistic is the sum over all cells of
`(observed - expected)^2 / expected`, with `(k - 1)^2` degrees of freedom.

A check passes when its statistic is below the critical value for its degrees of freedom:

| Check                                       | Degrees of freedom | Critical value | Measured |
| ------------------------------------------- | ------------------ | -------------- | -------- |
| goodness of fit, 5000/5000, string ids      | 1                  | 10.828         | 0.117    |
| goodness of fit, 3300/3300/3400, string ids | 2                  | 13.816         | 1.031    |
| goodness of fit, 1000/9000, string ids      | 1                  | 10.828         | 0.178    |
| goodness of fit, 5000/5000, integer ids     | 1                  | 10.828         | 2.480    |
| independence, seed A against seed B, 2 by 2 | 1                  | 10.828         | 0.224    |
| independence, seed A against seed B, 3 by 3 | 4                  | 18.467         | 3.569    |

The measured column is what this library gave when the file was published. The id sets are fixed, so
a statistic is a constant, never a random draw: it either always passes or always fails, and a failing
check is a finding about the algorithm, not a reason to pick other ids. This repository's conformance
test recomputes every check from the file's own `uniformity` block and requires each to stay below its
critical value, so the block cannot drift from what the tests prove.

Goodness of fit says the arms get their share. Independence says two experiments with different random seeds
choose arms without correlation.

## Regenerating the file

The file is written by the generator, never by hand. From `packages/openchameleon`:

```
pnpm run vectors:write
```

This runs the conformance test with `OPENCHAMELEON_WRITE_VECTORS=1`, which makes the test write the
file from `generateVectorsText()` before it compares. A normal test run only compares: it fails if the
file differs from the generator's output by a single byte, and it fails if the library no longer
passes the file.

To add or change a case, edit the fixed lists in `generate.ts`, run `pnpm run vectors:write`, read the
diff, and commit the generator and the file together.

`pnpm check:vectors` then runs `reference.py` over the new file, so every changed value is reproduced
by the independent implementation before the change can merge.

## Versions

- `specVersion` is the version of this file. Adding, removing or
  changing any published vector raises it, and the change is named in the release notes.
- `algorithmVersion` is the version of the assignment algorithm. Changing how an id becomes a bucket or
  an arm is a new algorithm version, with its own vectors; it is never a change to existing vectors.

## How the checks prove themselves

`conformance.test.ts` checks the file and the code in six ways:

1. **One-place changes fail.** It runs the runner against copies of the implementation, each changed in
   one place, and requires at least one mismatch for each: seed 0 instead of the experiment's, the seed
   written as text before the id, the digest taken modulo 10,000, the digest scaled by 2^32 - 1, its top bit flipped, the digest read as signed, a number hashed as `"123.0"`
   text, and the range scan inclusive at the end. An implementation that accepts an id it must refuse,
   and one that repairs a lone surrogate instead of refusing it, fail too.
2. **The file is well-formed.** Every string in it, keys included, is well-formed Unicode and the text is
   ASCII, so any strict JSON parser loads it.
3. **`-0` hashes as `0`.** The `-0` case, written as the JSON literal, has the digest, bucket and arm of
   the id `0`.
4. **The library passes.** `getVariation`'s own path passes every case and refuses every invalid id, so
   does the reference other tests compare with (`../helpers/reference-assign.ts`), and the generator reproduces the file byte for byte.
5. **The published statistics hold.** It recomputes every statistic in the uniformity block, so a change
   that skews the distribution fails.
6. **The invalid byte strings have no string form.** A strict UTF-8 decode of every `invalidUtf8` entry
   throws, so a well-formed byte string added to the section makes the test fail, and a strict decode
   round-trips every string id in `cases`, so an ill-formed id added there fails too.

`reference.py` is the standing independent check, run by `pnpm check:vectors` on every check and in
CI. It was checked both ways when it was added: a changed value in a copy of the file made it exit 1,
and so did a changed constant in a copy of the program. A vectors file that every one of these still
passed would prove nothing.
