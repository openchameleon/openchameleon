"""A standing, independent check of the conformance vectors file.

Usage:  python3 -I reference.py assignment-vectors.json

Python 3 standard library only. It was written from the algorithm text and the README in this folder,
not from this library's TypeScript, so it fails if the library and the file ever agree on a mistake.
It reads the file, recomputes every case's digest, bucket and arm, checks that every `invalid` id is
refused, builds every `invalidUtf16` id from its code units and checks that it is refused too, checks that
every `invalidUtf8` byte string fails a strict UTF-8 decode (an id that is not well-formed Unicode is
invalid), checks that the UTF-8 bytes of every string id in `cases` pass that same decode (a valid id is
never refused), and exits 0 with one summary line or 1 with one line per mismatch.

The algorithm:
  digest  = MurmurHash3 x86 32-bit over the UTF-8 bytes of the id as a string (a safe integer becomes
            its decimal digits), seeded with the experiment's seed (0 to 4294967295), unsigned
  bucket  = (digest * 10000) >> 32     (integer arithmetic)
  arm     = the arm whose half-open range holds the bucket; ranges are running totals of splits

The hash is checked first against public MurmurHash3 x86 32-bit values (the reference implementation
by Austin Appleby, public domain, and the widely reproduced test strings below). The expected values
are the ones every conformant port publishes: "" seed 0 -> 0, "" seed 1 -> 0x514E28B7,
"test" seed 0 -> 0xBA6BD213, "Hello, world!" seed 0 -> 0xC0363E43 and the "quick brown fox" sentence
seed 0 -> 0x2E4FF723.
"""

import json
import sys

MASK = 0xFFFFFFFF
N_BUCKETS = 10000
MAX_ID_BYTES = 256
MAX_SAFE = 2**53 - 1
MAX_SEED = 2**32 - 1


def rotl(value, bits):
    return ((value << bits) | (value >> (32 - bits))) & MASK


def murmur3_x86_32(data, seed):
    c1 = 0xCC9E2D51
    c2 = 0x1B873593
    h = seed & MASK
    length = len(data)
    for offset in range(0, length - length % 4, 4):
        k = int.from_bytes(data[offset : offset + 4], "little")
        k = (k * c1) & MASK
        k = rotl(k, 15)
        k = (k * c2) & MASK
        h ^= k
        h = rotl(h, 13)
        h = (h * 5 + 0xE6546B64) & MASK
    tail = data[length - length % 4 :]
    k = 0
    if len(tail) >= 3:
        k ^= tail[2] << 16
    if len(tail) >= 2:
        k ^= tail[1] << 8
    if len(tail) >= 1:
        k ^= tail[0]
        k = (k * c1) & MASK
        k = rotl(k, 15)
        k = (k * c2) & MASK
        h ^= k
    h ^= length
    h ^= h >> 16
    h = (h * 0x85EBCA6B) & MASK
    h ^= h >> 13
    h = (h * 0xC2B2AE35) & MASK
    h ^= h >> 16
    return h


PUBLIC_HASH_VALUES = [
    ("", 0, 0x00000000),
    ("", 1, 0x514E28B7),
    ("test", 0, 0xBA6BD213),
    ("Hello, world!", 0, 0xC0363E43),
    ("The quick brown fox jumps over the lazy dog", 0, 0x2E4FF723),
]


def is_surrogate(char):
    return 0xD800 <= ord(char) <= 0xDFFF


def id_to_string(value):
    """The string to hash for a valid id, or None when the id must be refused."""
    if isinstance(value, bool):
        return None  # a Python bool is an int; a boolean is never an id
    if isinstance(value, str):
        if value == "":
            return None
        if any(is_surrogate(c) for c in value):
            return None  # Python reads a surrogate pair as one character, so any left is lone
        if len(value.encode("utf-8")) > MAX_ID_BYTES:
            return None
        return value
    if isinstance(value, int):
        return str(value) if -MAX_SAFE <= value <= MAX_SAFE else None
    if isinstance(value, float):
        if value.is_integer() and -MAX_SAFE <= value <= MAX_SAFE:
            return str(int(value))
        return None
    return None  # null, an object, an array


def utf16_to_string(units):
    """The string a UTF-16 language would hold: pairs combine, lone surrogates stay as they are."""
    raw = b"".join(unit.to_bytes(2, "little") for unit in units)
    return raw.decode("utf-16-le", "surrogatepass")


def utf8_id_is_refused(hex_text):
    """True when the hex bytes are not well-formed UTF-8, so the id they spell must be refused."""
    return bytes_are_refused(bytes.fromhex(hex_text))  # bad hex raises ValueError, handled by the caller


def bytes_are_refused(data):
    """True when the bytes are not well-formed UTF-8, so the id they spell must be refused.

    The rule from the spec: an id that is not well-formed Unicode is invalid. Python's strict UTF-8
    decoder rejects overlongs, encoded surrogates, bytes c0, c1 and f5 to ff, truncated sequences,
    stray continuation bytes and code points above U+10FFFF, which is the list the spec gives.
    """
    try:
        data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        return True
    return False


def arm_for(arms, splits, bucket):
    start = 0
    for arm, count in zip(arms, splits):
        end = start + count
        if start <= bucket < end:
            return arm
        start = end
    return None


def main(argv):
    problems = []

    for text, seed, expected in PUBLIC_HASH_VALUES:
        got = murmur3_x86_32(text.encode("utf-8"), seed)
        if got != expected:
            problems.append(
                f"hash self-check: {text!r} seed {seed}: expected {expected:#010x}, got {got:#010x}"
            )
    if problems:
        print("\n".join(problems))
        return 1

    if len(argv) != 2:
        print("usage: reference.py <assignment-vectors.json>")
        return 1
    problems = self_check()
    if not problems:
        with open(argv[1], "r", encoding="utf-8") as handle:
            data = json.load(handle)
        problems = check_vectors(data)

    if problems:
        print("\n".join(problems))
        return 1
    print(
        f"reference.py: {len(data['cases'])} cases, {len(data['invalid'])} invalid ids, "
        f"{len(data['invalidUtf16'])} invalid UTF-16 ids and {len(data['invalidUtf8'])} invalid UTF-8 byte strings "
        "all agree"
    )
    return 0


def self_check():
    """This program must itself refuse a file of another version and a seed out of range.

    Each made-up file is right in every other way. The seed 2^32 hashes like the seed 0, so only the
    range check can refuse it.
    """
    digest = murmur3_x86_32(b"a", 0)
    case = {
        "id": "a",
        "seed": 0,
        "arms": ["only"],
        "splits": [N_BUCKETS],
        "digest": digest,
        "bucket": (digest * N_BUCKETS) >> 32,
        "variation": "only",
    }
    good = {
        "specVersion": 2,
        "algorithmVersion": 2,
        "cases": [case],
        "invalid": [{"id": ""}],
        "invalidUtf16": [{"codeUnits": [0xD800]}],
        "invalidUtf8": [{"hex": "ff"}],
    }
    made_up = (
        ("a file of specVersion 1", {**good, "specVersion": 1}),
        ("a seed of 2^32", {**good, "cases": [{**case, "seed": MAX_SEED + 1}]}),
    )
    problems = [f"self-check: accepted {name}" for name, bad in made_up if not check_vectors(bad)]
    # Without this the two above would pass for any reason at all, such as a mistake in `good`.
    return problems + [f"self-check: refused the good file: {line}" for line in check_vectors(good)]


def check_vectors(data):
    """One line per disagreement with the file's contents; none when it all agrees."""
    problems = []
    if data.get("specVersion") != 2 or data.get("algorithmVersion") != 2:
        return ["reference.py knows specVersion 2 and algorithmVersion 2 only"]
    for section in ("cases", "invalid", "invalidUtf16", "invalidUtf8"):
        if not data.get(section):
            return [f"reference.py: the section {section!r} is missing or empty"]

    cases = data["cases"]
    for index, case in enumerate(cases):
        text = id_to_string(case["id"])
        if text is None:
            problems.append(f"cases[{index}] id {case['id']!r}: expected a placement, got refused")
            continue
        if isinstance(case["id"], str) and bytes_are_refused(case["id"].encode("utf-8")):
            problems.append(f"cases[{index}] id {case['id']!r}: its UTF-8 bytes are refused by the byte rule")
        seed = case["seed"]
        if type(seed) is not int or not 0 <= seed <= MAX_SEED:
            problems.append(f"cases[{index}] id {case['id']!r}: seed {seed!r} is not a whole number in range")
            continue
        digest = murmur3_x86_32(text.encode("utf-8"), seed)
        bucket = (digest * N_BUCKETS) >> 32
        arm = arm_for(case["arms"], case["splits"], bucket)
        if sum(case["splits"]) != N_BUCKETS or len(case["arms"]) != len(case["splits"]):
            problems.append(f"cases[{index}] id {case['id']!r}: splits do not cover 10000 buckets")
        for name, expected, got in (
            ("digest", case["digest"], digest),
            ("bucket", case["bucket"], bucket),
            ("variation", case["variation"], arm),
        ):
            if expected != got:
                problems.append(
                    f"cases[{index}] id {case['id']!r} {name}: expected {expected!r}, got {got!r}"
                )

    invalid = data["invalid"]
    for index, item in enumerate(invalid):
        if id_to_string(item["id"]) is not None:
            problems.append(f"invalid[{index}] id {item['id']!r}: expected refused, got accepted")

    invalid_utf16 = data["invalidUtf16"]
    for index, item in enumerate(invalid_utf16):
        if id_to_string(utf16_to_string(item["codeUnits"])) is not None:
            problems.append(
                f"invalidUtf16[{index}] id {item['codeUnits']!r}: expected refused, got accepted"
            )

    invalid_utf8 = data["invalidUtf8"]
    for index, item in enumerate(invalid_utf8):
        try:
            refused = utf8_id_is_refused(item["hex"])
        except ValueError:
            problems.append(f"invalidUtf8[{index}] hex {item['hex']!r}: not a string of hex byte pairs")
            continue
        if not refused:
            problems.append(
                f"invalidUtf8[{index}] bytes {item['hex']!r}: expected refused, got accepted"
            )

    return problems


if __name__ == "__main__":
    sys.exit(main(sys.argv))
