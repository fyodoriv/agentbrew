# Sync cutover: applied-state check

Issue: #1636. Script: [`applied_state_check.py`](applied_state_check.py).
Test: [`src/revamp/applied-state-check.test.ts`](../src/revamp/applied-state-check.test.ts).

## Why

The revamp plan switches the sync writer from TypeScript to Rust only after an
applied-state check passes. Two reviews (2026-12-04) found two ways the old
check could pass after it lost user data:

- A hand-written comment removed from `~/.codex/config.toml` is invisible to a
  parsed TOML or JSONC compare.
- When both writers drop the same seeded entry, a writer-vs-writer compare
  still passes.

## What the check does

Run both writers from the same seed home into two scratch homes. Then:

1. It compares the two homes path by path: file type, literal symlink target,
   permission mode and content. `diff -r` follows symlinks, so it passes a link
   replaced by an identical copy; this check fails it.
2. It parses JSON, JSONC and TOML, so key order and spacing do not count.
3. It compares the comment text of JSONC and TOML files too: full-line,
   end-of-line and `/* */` comments. A `#` or `//` inside a string is not a comment.
   The TOML scan follows single-line and multiline basic and literal strings.
   Only basic strings use backslash escapes.
4. It checks each home on its own against a seed spec: the hand-written
   entries and comments that every writer must keep. This catches an entry
   that both writers drop.
5. A file it cannot parse counts as a difference. It never passes silently,
   even when both homes hold the same broken file (#1845).

## How to run it

```bash
python3 -I revamp/applied_state_check.py --selftest
python3 -I revamp/applied_state_check.py --seed-spec SPEC.tsv HOME_A HOME_B
```

`SPEC.tsv` has one tab-separated row per required item. Lines that start with
`#` are notes.

```text
.claude.json	key	mcpServers/handmade
.codex/config.toml	comment	# hand comment
```

Each spec path must end in `.json`, `.jsonc` or `.toml`. A `key` value is a
`/`-separated key path.

Exit codes: `0` the homes match and keep every seed item; `1` a difference or
a lost seed item (the output names each one); `2` a usage error. A usage error
prints one line to stderr. These are usage errors:

- A home path that is not a directory. Both homes are writer outputs, so a
  missing one is a typo, never an empty home that passes.
- A missing, unreadable, empty or whitespace-only seed spec. A spec with
  only a `#` note still allows a comparison without seed requirements.
- A spec row without exactly three tab-separated columns, with a kind other
  than `key` or `comment`, or with a path that is not JSON, JSONC or TOML.
  The error names the line number and omits the row contents.

TOML dates, times and datetimes compare by value. A date and the same text as
a string are different values.

## Self-test controls

The self-test has 2 positive controls (the same writer; key order and spacing
only) and 12 negative controls. The 7 from the issue: link replaced by an
identical copy, link target changed, mode changed, hand-written entry dropped,
TOML comment removed, JSONC comment removed, and the same entry dropped by
both writers. Added on the way: one writer ignores an overlay, both writers
ignore an overlay, a TOML end-of-line comment removed, and a JSONC comment
that is not in the seed spec removed (only the comment compare can see that).
Added for #1845: both homes hold the same unparsable file that no seed row
names (only the unparsable rule can see that).

Each part of the check has a mutant that the self-test kills: no comment
compare, no seed check, a comment scan that ignores strings, no link target,
no file mode, end-of-line comments dropped, and identical unparsable files
treated as equal.

## M13 native HTTPS writer prediction

- **Hypothesis**: Running both writers on the same synthetic overlay exposes missing servers and lost hand edits before a live switch.
- **Measurement**: Run `python3 -I revamp/mcp-writer-parity.py`, which runs `applied_state_check.py --seed-spec SPEC.tsv HOME_A HOME_B` and checks the written server values.
- **Success**: Zero differences, zero lost seed items, exact server values for Claude, Codex, and both OpenCode formats, and zero writes outside the scratch homes.
- **Pivot**: Keep TypeScript for any client with one or more mismatches or an unexplained file mode change.
- **Anchor**: [#3323](https://github.com/fyodoriv/agentbrew/issues/3323), [#1636](https://github.com/fyodoriv/agentbrew/issues/1636), and [#1649](https://github.com/fyodoriv/agentbrew/issues/1649).

### Run the paired writers

From the repository root with Node dependencies and Rust installed, run:

```bash
heavy-run cargo build --locked --manifest-path rust/mcp-writer-fixture/Cargo.toml
heavy-run python3 -I revamp/mcp-writer-parity.py
```

The harness merges a synthetic Agentfile overlay and calls the real
`syncWithAdapter` for Claude JSON, Codex TOML, OpenCode JSON, and OpenCode
JSONC. The Rust fixture writer inserts the same HTTPS server and literal
headers into an existing file. Each writer runs in its own scratch home.
Linux uses Landlock ABI 3 or newer to restrict file-content writes and
directory entry changes. Metadata calls such as `chmod` and `chown` fall
outside those Landlock rules. macOS uses `sandbox-exec`.
Controls test that both writer sandboxes refuse content writes to the peer
home and the outside canary. Around each writer and sandbox probe, the
harness compares the peer home's contents and metadata, including its root
mode, and checks the outside canary. A sibling root mode change must fail.

The applied-state gate compares the homes. Independent assertions check
each config against the seed plus the exact server, check modes and links,
and catch both writers agreeing on the wrong value. Mode change controls
cover the home root and the outside canary. Rust must refuse a name
collision, malformed input, and a symlink at the config or parent path.
The seed includes TypeScript's stable lock sibling to model a prior sync.

Use `--reference-only` to check the TypeScript side without building Rust.
This slice covers new HTTPS entries with literal headers. Production sync,
locking, ownership, conflict handling, and its Codex header receipts stay
in TypeScript. The harness passes the JSONC path directly to the OpenCode
adapter. Production config discovery defaults to `opencode.json`.
The fixture does not invoke any client or contact the server.

## Limits

- JSONC with trailing commas does not parse, so it shows as a difference,
  even when both homes have the same file.
- A comment that moves to another line still matches; the check compares the
  comment texts in order, not their line numbers.
