"""Applied-state check for the sync writer cutover (TypeScript writer to Rust writer).

Both writers run from the same seed home into two scratch homes. This check compares
the two homes path by path: file type, literal symlink target, permission mode and
content. JSON, JSONC and TOML are parsed, so key order does not matter. Their comments
are compared as text too, because a parsed compare passes a deleted comment.
diff -r follows symlinks, so a link replaced by a byte-identical copy passes it; this
check fails it.

It also checks each home on its own against the seed spec: the hand-written entries
and comments the writers must keep. Two writers that drop the same entry still match
each other, so the writer-vs-writer compare alone cannot catch that.

Run: python3 -I revamp/applied_state_check.py --selftest
     python3 -I revamp/applied_state_check.py --seed-spec SPEC.tsv HOME_A HOME_B
SPEC.tsv rows, tab-separated: <path> key <a/b/c>  or  <path> comment <exact comment text>
Exit: 0 equal and every seed item kept; 1 a difference or a lost seed item; 2 usage
      (also a missing home, a missing seed spec, or a malformed spec row).
"""
import json
import os
import stat
import sys
import tempfile
import tomllib

MARKS = {'.toml': '#', '.jsonc': '//'}
PARSED = ('.json', '.jsonc', '.toml')


class UsageError(Exception):
    """Bad input: the check cannot run, so it exits 2 with this one-line reason."""


def tag(value):
    """JSON form of a TOML date, time or datetime. Tagged, so it differs from a string."""
    return {'toml-' + type(value).__name__: value.isoformat()}


def split_comments(text, mark):
    """Return (text without comments, comment texts). A mark inside a string is text."""
    code, notes, i, quote = [], [], 0, None
    while i < len(text):
        c = text[i]
        if quote:
            if c == '\\' and quote[0] == '"':
                code.append(text[i:i + 2])
                i += 2
                continue
            if text.startswith(quote, i):
                end = i + len(quote)
                # TOML permits one or two content quotes just before the closing three.
                if len(quote) == 3:
                    while end < len(text) and text[end] == c:
                        end += 1
                code.append(text[i:end])
                i, quote = end, None
                continue
        elif c in '"\'':
            quote = c * 3 if mark == '#' and text.startswith(c * 3, i) else c
            code.append(quote)
            i += len(quote)
            continue
        elif text.startswith(mark, i) or (mark == '//' and text.startswith('/*', i)):
            block = text.startswith('/*', i)
            end = text.find('*/', i + 2) + 2 if block else text.find('\n', i)
            end = len(text) if end < (2 if block else 0) else end
            notes.append(text[i:end].strip())
            i = end
            continue
        code.append(c)
        i += 1
    return ''.join(code), tuple(notes)


def parse(rel, raw):
    """Return (parsed data, comment texts) for a JSON, JSONC or TOML file, else None."""
    ext = os.path.splitext(rel)[1]
    if ext not in PARSED:
        return None
    text = raw.decode()
    code, notes = split_comments(text, MARKS[ext]) if ext in MARKS else (text, ())
    return (tomllib.loads(code) if ext == '.toml' else json.loads(code)), notes


def snapshot(root):
    out = {}
    for d, dirs, files in os.walk(root, followlinks=False):
        for n in dirs + files:
            p = os.path.join(d, n)
            rel = os.path.relpath(p, root)
            st = os.lstat(p)
            if stat.S_ISLNK(st.st_mode):
                out[rel] = ('link', os.readlink(p))
            elif stat.S_ISDIR(st.st_mode):
                out[rel] = ('dir', oct(st.st_mode & 0o7777))
            else:
                raw = open(p, 'rb').read()
                try:
                    parsed = parse(rel, raw)
                    body = raw if parsed is None else (json.dumps(parsed[0], sort_keys=True, default=tag), parsed[1])
                except ValueError as e:  # fail closed: an unreadable file is a difference
                    body = ('unparsable', raw, type(e).__name__)
                out[rel] = ('file', oct(st.st_mode & 0o7777), body)
    return out


def unparsable(entry):
    return entry is not None and entry[0] == 'file' and isinstance(entry[2], tuple) and entry[2][0] == 'unparsable'


def compare(a, b):
    """Paths that differ. An unparsable file is a difference even when both homes match."""
    sa, sb = snapshot(a), snapshot(b)
    return [k for k in sorted(set(sa) | set(sb))
            if sa.get(k) != sb.get(k) or unparsable(sa.get(k)) or unparsable(sb.get(k))]


def read_spec(path):
    rows = []
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except OSError as e:
        raise UsageError('cannot read seed spec: %s.' % e.strerror) from None
    except UnicodeDecodeError:
        raise UsageError('seed spec must be UTF-8.') from None
    if not text.strip():
        raise UsageError('seed spec is empty.')
    for n, line in enumerate(text.split('\n'), 1):
        if line.strip() and not line.startswith('#'):
            where = 'seed spec line %d: ' % n
            cols = line.split('\t')
            if len(cols) != 3:
                raise UsageError(where + 'expected 3 tab-separated columns, got %d.' % len(cols))
            rel, kind, val = cols
            if kind not in ('key', 'comment'):
                raise UsageError(where + 'kind must be key or comment.')
            if os.path.splitext(rel)[1] not in PARSED:
                raise UsageError(where + 'path must end in ' + ', '.join(PARSED) + '.')
            rows.append((rel, kind, tuple(val.split('/')) if kind == 'key' else val))
    return rows


def seed_missing(root, spec):
    out = []
    for rel, kind, val in spec:
        p = os.path.join(root, rel)
        try:
            data, notes = parse(rel, open(p, 'rb').read()) if os.path.isfile(p) else ({}, ())
        except ValueError:
            data, notes = {}, ()
        if kind == 'comment':
            ok = val in notes
        else:
            for k in val:
                data = data.get(k) if isinstance(data, dict) else None
            ok = data is not None
        if not ok:
            out.append(rel + ':' + ('/'.join(val) if kind == 'key' else val))
    return out


def gate(a, b, spec):
    """Pass only when the homes match and each keeps every seed item."""
    return compare(a, b) + ['A ' + m for m in seed_missing(a, spec)] + ['B ' + m for m in seed_missing(b, spec)]


SELFTEST_SPEC = [  # hand-written items the tool does not manage, plus one overlay entry
    ('.claude.json', 'key', ('mcpServers', 'handmade')),
    ('.codex/config.toml', 'comment', '# hand comment'),
    ('.codex/config.toml', 'comment', '# keep: hand pin'),
    ('.config/opencode/opencode.jsonc', 'comment', '// hand note'),
    ('.config/opencode/opencode.jsonc', 'key', ('extra',)),
    # Expected output, not seed: the scratch homes get one synthetic overlay with one
    # MCP server, so a writer that ignores overlays fails even when both writers agree.
    ('.claude.json', 'key', ('mcpServers', 'overlay-only')),
]
SERVERS = {'handmade': {'command': 'x'}, 'managed': {'command': 'v2'}, 'overlay-only': {'command': 'o'}}
TOML = '# hand comment\nmodel = "m"\nurl = "https://example.com/#frag"\npin = "1.2" # keep: hand pin\n'
JSONC = '{\n  // hand note\n  "extra": 1,\n  "url": "https://example.com//x",\n  "model": "m" /* managed */\n}\n'


def write(path, text, mode=None):
    open(path, 'w').write(text)
    if mode:
        os.chmod(path, mode)


def servers(*drop):
    return json.dumps({'mcpServers': {k: v for k, v in SERVERS.items() if k not in drop}})


def seed(root):
    os.makedirs(os.path.join(root, '.codex'))
    os.makedirs(os.path.join(root, '.config', 'opencode'))
    write(os.path.join(root, 'AGENTS.src.md'), 'rules\n')
    os.symlink('AGENTS.src.md', os.path.join(root, 'AGENTS.md'))
    write(os.path.join(root, '.claude.json'), servers(), 0o600)
    write(os.path.join(root, '.codex', 'config.toml'), TOML)
    write(os.path.join(root, '.config', 'opencode', 'opencode.jsonc'), JSONC)


def both(change):
    """Mark a control that changes both homes the same way."""
    return ('both', change)


def drop_both(*names):
    return both(lambda h: write(h + '/.claude.json', servers(*names), 0o600))


def relink(b, target):
    os.remove(b + '/AGENTS.md')
    os.symlink(target, b + '/AGENTS.md')


CONTROLS = {  # name: (expect a difference, change home B, or both(change) for both homes)
    'positive: same writer': (False, lambda b: None),
    'positive: key order and spacing only': (False, lambda b: (
        write(b + '/.claude.json', json.dumps({'mcpServers': dict(reversed(SERVERS.items()))}, indent=2)),
        write(b + '/.codex/config.toml', TOML.replace(' = ', '=')))),
    'link replaced by identical copy': (True, lambda b: (os.remove(b + '/AGENTS.md'), write(b + '/AGENTS.md', 'rules\n'))),
    'link target changed': (True, lambda b: relink(b, 'OTHER.md')),
    'mode changed 600 -> 644': (True, lambda b: os.chmod(b + '/.claude.json', 0o644)),
    'hand-written entry dropped': (True, lambda b: write(b + '/.claude.json', servers('handmade'))),
    'one writer ignores overlay': (True, lambda b: write(b + '/.claude.json', servers('overlay-only'))),
    'TOML comment only removed': (True, lambda b: write(b + '/.codex/config.toml', TOML.replace('# hand comment\n', ''))),
    'TOML end-of-line comment removed': (True, lambda b: write(b + '/.codex/config.toml', TOML.replace(' # keep: hand pin', ''))),
    'JSONC comment only removed': (True, lambda b: write(b + '/.config/opencode/opencode.jsonc', JSONC.replace('  // hand note\n', ''))),
    # Not in the seed spec, so only the writer-vs-writer comment compare can see it.
    'JSONC unlisted comment removed': (True, lambda b: write(b + '/.config/opencode/opencode.jsonc', JSONC.replace(' /* managed */', ''))),
    'both writers drop seed entry': (True, drop_both('handmade')),
    'both writers ignore overlay': (True, drop_both('overlay-only')),
    # Issue #1845: the same corruption in both homes, in a file no seed row names.
    'both homes same unparsable file': (True, both(lambda h: write(h + '/.codex/other.toml', 'command = \n'))),
}


def selftest():
    hits = {True: 0, False: 0}
    for name, (want_diff, mutate) in CONTROLS.items():
        with tempfile.TemporaryDirectory() as t:
            a, b = t + '/a', t + '/b'
            seed(a)
            seed(b)
            homes, change = ((a, b), mutate[1]) if isinstance(mutate, tuple) else ((b,), mutate)
            for h in homes:
                change(h)
            diff = gate(a, b, SELFTEST_SPEC)
            passed = bool(diff) == want_diff
            hits[want_diff] += passed
            print('%-36s %-11s differences=%s' % (name, 'as expected' if passed else 'WRONG', ','.join(diff) or '-'))
    neg = sum(1 for w, _ in CONTROLS.values() if w)
    pos = len(CONTROLS) - neg
    print('negative controls detected: %d of %d; positive controls equal: %d of %d' % (hits[True], neg, hits[False], pos))
    return 0 if (hits[True], hits[False]) == (neg, pos) else 1


def main(argv):
    if argv == ['--selftest']:
        return selftest()
    if len(argv) != 4 or argv[0] != '--seed-spec':
        print(__doc__.strip().split('\n\n')[-1], file=sys.stderr)
        return 2
    try:
        for h in argv[2:]:
            if not os.path.isdir(h):
                raise UsageError('home is not a directory: ' + h)
        d = gate(argv[2], argv[3], read_spec(argv[1]))
    except UsageError as e:
        print('applied_state_check: ' + str(e), file=sys.stderr)
        return 2
    print('\n'.join(d) or 'identical, every seed item kept')
    return 1 if d else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
