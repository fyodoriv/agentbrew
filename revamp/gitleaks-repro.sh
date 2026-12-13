#!/bin/bash
# Reproduce the plan's gitleaks test (row X16): a custom rule alone drops the
# built-in secret rules, and `[extend] useDefault = true` brings them back.
#
#   bash revamp/gitleaks-repro.sh          run the test, print one row per config
#   bash revamp/gitleaks-repro.sh token    print the synthetic GitHub token only
#
# Expected on gitleaks 8.30.1 (exit codes for clean / private / token):
#   custom-only  0/42/0
#   extend       0/42/42
# Exit 0 when both rows match, 1 when a row differs, 2 when gitleaks is missing.
#
# The token is synthetic and the same on every machine: "ghp_" plus the first
# 36 hex characters of sha256("revamp-gitleaks-fixture"). It has the shape of a
# GitHub classic token, so the built-in github-pat rule matches it, but its
# checksum is not valid, so GitHub would never issue it. It is built at run
# time, so no token-like string is stored in this repo.
set -euo pipefail

SEED="revamp-gitleaks-fixture"

fake_github_token() {
  printf 'ghp_%s\n' "$(printf '%s' "$SEED" | shasum -a 256 | cut -c1-36)"
}

if [ "${1:-}" = token ]; then fake_github_token; exit 0; fi

command -v gitleaks >/dev/null 2>&1 || { echo "gitleaks is not installed" >&2; exit 2; }

t="$(mktemp -d "${TMPDIR:-/tmp}/gitleaks-repro.XXXXXX")"
trap 'rm -rf "$t"' EXIT
mkdir -p "$t/clean" "$t/private" "$t/token"
printf 'plain notes, nothing secret\n' >"$t/clean/notes.txt"
printf 'owner = DEMO_SENTINEL_1234\n' >"$t/private/notes.txt"
printf 'token = "%s"\n' "$(fake_github_token)" >"$t/token/config.txt"

rule='[[rules]]
id = "demo-private-name"
description = "made-up private name"
regex = '"'''DEMO_SENTINEL_[0-9]{4}'''"'
'
printf '%s' "$rule" >"$t/custom-only.toml"
printf '[extend]\nuseDefault = true\n\n%s' "$rule" >"$t/extend.toml"

scan() { # config input -> exit code
  local rc=0
  gitleaks dir "$t/$2" --config "$t/$1.toml" --no-banner --exit-code 42 >/dev/null 2>&1 || rc=$?
  printf '%s' "$rc"
}

echo "gitleaks $(gitleaks version)"
fail=0
for cfg in custom-only extend; do
  got="$(scan "$cfg" clean)/$(scan "$cfg" private)/$(scan "$cfg" token)"
  case "$cfg" in custom-only) want=0/42/0 ;; *) want=0/42/42 ;; esac
  verdict=pass
  [ "$got" = "$want" ] || { verdict=fail; fail=1; }
  printf '%-12s %-9s want %-9s %s\n' "$cfg" "$got" "$want" "$verdict"
done
exit "$fail"
