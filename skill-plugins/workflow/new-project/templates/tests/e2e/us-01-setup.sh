#!/usr/bin/env bash
# US-01 (happy path): a new contributor runs the one-line setup and gets a
# healthy machine. Copies the repo to a scratch dir so the real checkout is
# never touched. Replace or extend with the first real user story.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/e2e-setup.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

# macOS bsdtar stops reading at the end-of-archive marker. The `cat` reads the rest of the
# stream, so the writing tar does not fail with "Write error" under pipefail.
tar -C "$root" --exclude=.git --exclude=node_modules --exclude=.venv --exclude=target \
  --exclude=private --exclude=.env --exclude=.metrics -cf - . | { tar -C "$scratch" -xf -; cat >/dev/null; }
# Dummy values for required env keys, so the doctor can pass in the copy.
[ -f "$scratch/.env.example" ] && sed -E 's/^([A-Z][A-Z0-9_]*)=[^#]*# required/\1=e2e-dummy # required/' \
  "$scratch/.env.example" > "$scratch/.env"
# Fast mode reuses nothing and installs nothing; E2E_COLD=1 runs the full stranger install.
skip=1; [ "${E2E_COLD:-0}" = 1 ] && skip=0
out="$(cd "$scratch" && SETUP_SKIP_DEPS=$skip scripts/setup.sh 2>&1)"
# `case` reads the captured text in this shell. A `| grep -q` pipe breaks once grep matches
# and `echo` is still writing, which pipefail reports as a failure on healthy output.
case "$out" in
  *"doctor: all checks passed"*) ;;
  *) echo "$out"; echo "FAIL: setup did not end healthy"; exit 1 ;;
esac
[ -d "$scratch/.metrics" ] || { echo "FAIL: setup did not create .metrics/"; exit 1; }
echo "ok US-01 setup"
