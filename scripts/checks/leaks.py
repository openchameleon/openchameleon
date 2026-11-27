#!/usr/bin/env python3
"""No packed file holds a credential.

A release publishes exactly the files `pnpm pack` puts in each tarball. This check reads those files'
contents (not the working tree) and fails when one holds:
  - a private key block (`-----BEGIN ... PRIVATE KEY-----`);
  - an AWS access key id (`AKIA` or `ASIA` followed by 16 upper-case letters or digits);
  - an npm access token (`npm_` followed by 36 letters or digits);
  - a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` followed by 36 or more characters, or `github_pat_`);
  - a Slack token (`xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-` followed by 10 or more characters);
  - an npm auth token or login written into an `.npmrc`-style line (`_authToken=`, `_auth=` or
    `_password=` at the start of a line or after a `:`, no spaces around `=`, followed by a literal, not a
    `${VARIABLE}` reference);
  - or whose own name is an `.env` file (`.env`, `.env.local`, ...).

Usage:
  python3 scripts/checks/leaks.py                      pack every package with `pnpm pack` into a temporary
                                                       folder, then scan those tarballs
  python3 scripts/checks/leaks.py PATH [PATH ...]      scan each PATH: a `.tgz`/`.tar.gz` tarball (every file
                                                       inside), a folder (every file below it, tarballs in it opened) or one file

Output: one line `<file>: <kind>` per finding, then a summary; `FAILED` and exit 1 on any finding, on
nothing scanned, or on a pack that fails; `OK` and exit 0 otherwise. The matched text is never printed.
Built-in probes (every rule on a planted fake, look-alikes that must not match, a tarball, a folder, and
that the report never contains the planted text) are replayed first on every run.

Not detected, on purpose: long high-entropy strings and generic `password=` assignments. They cannot be
told apart from hashes, integrity fields and source-map data in a built package without false positives,
and a check that cries wolf gets routed around. Known limits: a secret in a form none of the rules names
(a cloud key of another provider, a token split across lines, an encoded or compressed blob) passes; the
scan reads bytes as Latin-1 text, so a secret in a UTF-16 file is missed.
"""
import io
import os
import re
import subprocess
import sys
import tarfile
import tempfile

RULES = [
    ('a private key block', re.compile(rb'-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----')),
    ('an AWS access key id', re.compile(rb'(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])')),
    ('an npm access token', re.compile(rb'(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])')),
    ('a GitHub token', re.compile(rb'(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})')),
    ('a Slack token', re.compile(rb'(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}')),
    ('an npm auth token in a config line', re.compile(rb'_authToken\s*=\s*(?!\$\{)[^\s$]{8,}')),
    ('an npm login in a config line', re.compile(rb'(?:^|:)_(?:auth|password)=(?!\$\{)[^\s$]{4,}', re.M)),
]
ENV_NAME = re.compile(r'(^|/)\.env([^/]*)$')


def kinds_for(name, data):
    """The kinds of credential in one file: a list of descriptions, each at most once."""
    found = []
    if ENV_NAME.search(name):
        found.append('an env file')
    for kind, pattern in RULES:
        if pattern.search(data):
            found.append(kind)
    return found


def read_units(path):
    """Yield (display name, bytes) for every file at PATH; raise OSError or tarfile.TarError on a bad read."""
    if os.path.isdir(path):
        for folder, _dirs, files in os.walk(path):
            for f in sorted(files):
                yield from read_units(os.path.join(folder, f))
    elif path.endswith(('.tgz', '.tar.gz')):
        with tarfile.open(path, 'r:gz') as tar:
            for member in tar:
                if member.isfile():
                    fh = tar.extractfile(member)
                    yield f'{os.path.basename(path)}!{member.name}', fh.read() if fh else b''
    else:
        with open(path, 'rb') as fh:
            yield path, fh.read()


def scan(paths, out):
    """Scan the paths; print one line per finding. Returns (files scanned, findings)."""
    scanned = 0
    findings = 0
    for path in paths:
        for name, data in read_units(path):
            scanned += 1
            for kind in kinds_for(name, data):
                out.write(f'{name}: {kind}\n')
                findings += 1
    return scanned, findings


def pack_all(dest):
    """`pnpm pack` every package into DEST; returns the tarball paths, or None after printing why not."""
    root = repo_root()
    packages = os.path.join(root, 'packages')
    for name in sorted(os.listdir(packages)):
        pkg = os.path.join(packages, name)
        if not os.path.exists(os.path.join(pkg, 'package.json')):
            continue
        result = subprocess.run(
            ['pnpm', 'pack', '--pack-destination', dest], cwd=pkg, capture_output=True, text=True
        )
        if result.returncode != 0:
            print(f'leaks: pnpm pack failed in packages/{name} (build first: pnpm build)')
            return None
    tarballs = sorted(os.path.join(dest, f) for f in os.listdir(dest) if f.endswith('.tgz'))
    return tarballs


def repo_root():
    here = os.path.dirname(os.path.abspath(__file__))
    while True:
        if os.path.exists(os.path.join(here, '.git')):
            return here
        parent = os.path.dirname(here)
        if parent == here:
            print('leaks: not inside a git repository')
            sys.exit(1)
        here = parent


# Fakes are assembled from parts so this file never holds a credential-shaped string.
def _fakes():
    return {
        'a private key block': b'-----BEGIN ' + b'RSA PRIVATE KEY-----\nabc\n',
        'an AWS access key id': b'id = ' + b'AK' + b'IA' + b'ABCDEFGHIJKLMNOP' + b'\n',
        'an npm access token': b'npm' + b'_' + b'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' + b'\n',
        'a GitHub token': b'gh' + b'p_' + b'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' + b'\n',
        'a Slack token': b'xox' + b'b-' + b'1234567890-abcdefghij' + b'\n',
        'an npm auth token in a config line': b'//registry.npmjs.org/:_auth' + b'Token=abcd1234efgh5678\n',
        'an npm login in a config line': b'_auth' + b'=dXNlcjpwYXNz\n',
        'an npm login in a config line (password)': b'_pass' + b'word=hunter22\n',
        'an npm login in a config line (scoped)': b'//registry.npmjs.org/:_pass' + b'word=abcdefgh\n',
    }


LOOKALIKES = [
    ('an AWS id one character short', b'AK' + b'IA' + b'ABCDEFGHIJKLMNO'),
    ('an AWS id one character long', b'AK' + b'IA' + b'ABCDEFGHIJKLMNOPQ'),
    ('an AWS id inside a longer word', b'xAK' + b'IA' + b'ABCDEFGHIJKLMNOP'),
    ('an npm token one character short', b'npm' + b'_' + b'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R'),
    ('a public key block', b'-----BEGIN ' + b'PUBLIC KEY-----'),
    ('a GitHub token prefix alone', b'gh' + b'p_'),
    ('an auth token read from a variable', b'//registry.npmjs.org/:_auth' + b'Token=${NODE_AUTH_TOKEN}'),
    ('a base64 integrity value', b'sha512-' + b'Zm9vYmFyYmF6cXV4' * 8),
    ('an _auth read from a variable', b'_auth' + b'=${NPM_AUTH}'),
    ('a _password read from a variable', b'_pass' + b'word=${NPM_PASSWORD}'),
    ('a longer name ending in _auth', b'my_auth' + b'_x=abcdefgh'),
    ('a class field named _auth', b'this._auth = o.auth; this._password = o.password\n'),
    ('a property named _password', b'obj._pass' + b'word = secret\n'),
    ('an _auth assignment in code', b'this._auth' + b'=abcdefgh\n'),
    ('plain code', b'export const answer = 42\n'),
]


def probes_ok():
    ok = True

    def bad(msg):
        nonlocal ok
        ok = False
        print(f'probe misread: {msg}')

    fakes = _fakes()
    for kind, data in fakes.items():
        if kinds_for('dist/index.js', data) != [kind.split(' (')[0]]:
            bad(f'{kind} is not found as exactly that kind')
    for name, data in LOOKALIKES:
        if kinds_for('dist/index.js', data):
            bad(f'{name} must not match')
    for name in ['.env', 'dist/.env.local', 'package/.env.production']:
        if kinds_for(name, b'x') != ['an env file']:
            bad(f'{name} is not an env file')
    for name in ['dist/environment.js', 'dist/my.env.js', 'dist/x.envrc']:
        if kinds_for(name, b'x'):
            bad(f'{name} must not be an env file')

    with tempfile.TemporaryDirectory(prefix='oc leaks probe ') as tmp:
        clean = os.path.join(tmp, 'clean')
        os.makedirs(clean)
        with open(os.path.join(clean, 'a.js'), 'wb') as fh:
            fh.write(b'export const a = 1\n')
        planted = os.path.join(tmp, 'planted')
        os.makedirs(planted)
        secret = fakes['an AWS access key id']
        with open(os.path.join(planted, 'b.js'), 'wb') as fh:
            fh.write(secret)
        tgz = os.path.join(tmp, 'pkg-1.0.0.tgz')
        with tarfile.open(tgz, 'w:gz') as tar:
            for member, data in [('package/dist/x.js', secret), ('package/README.md', b'hello')]:
                info = tarfile.TarInfo(member)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))

        def run(paths):
            buf = io.StringIO()
            scanned, findings = scan(paths, buf)
            return scanned, findings, buf.getvalue()

        if run([clean])[:2] != (1, 0):
            bad('a clean folder passes')
        scanned, findings, text = run([planted])
        if (scanned, findings) != (1, 1):
            bad('a planted key in a folder fails')
        scanned, findings, text_tgz = run([tgz])
        if (scanned, findings) != (2, 1) or 'pkg-1.0.0.tgz!package/dist/x.js' not in text_tgz:
            bad('a planted key in a tarball fails and names the file inside it')
        if 'an AWS access key id' not in text_tgz:
            bad('the report names the kind')
        needle = secret.strip().split(b' = ')[-1].decode()
        if needle in text or needle in text_tgz or needle[4:12] in text_tgz:
            bad('the report must never contain the matched text')
    return ok


def main(argv):
    if not probes_ok():
        print('leaks: FAILED (the rules no longer read their own examples)')
        return 1
    if argv:
        paths = argv
        for p in paths:
            if not os.path.exists(p):
                print(f'leaks: FAILED (scope error: {p} does not exist)')
                return 1
        scanned, findings = scan(paths, sys.stdout)
    else:
        with tempfile.TemporaryDirectory(prefix='oc leaks packs ') as dest:
            tarballs = pack_all(dest)
            if not tarballs:
                print('leaks: FAILED (scope error: no tarball was packed)')
                return 1
            scanned, findings = scan(tarballs, sys.stdout)
    if scanned == 0:
        print('leaks: FAILED (scope error: no file was scanned)')
        return 1
    if findings:
        print(f'leaks: {findings} finding(s) in {scanned} files. FAILED')
        return 1
    print(f'leaks: {scanned} files read, no credential found. OK')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
