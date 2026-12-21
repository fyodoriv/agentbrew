#!/bin/bash
# Security lint for production source files.
# Test files are excluded — they may use restricted patterns for testing.
set -euo pipefail

ERRORS=0

# 1. Ban execSync — use execFileSync or spawnSync with array args instead
VIOLATIONS=$(grep -rn "import.*execSync" src/ --include='*.ts' \
  | grep -v '\.test\.ts' \
  | grep -v 'security-regression' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ execSync imports found in production code:"
  echo "$VIOLATIONS"
  echo "   Use execFileSync or spawnSync with array args instead."
  ERRORS=$((ERRORS + 1))
fi

# 2. Ban eval() — code injection risk
VIOLATIONS=$(grep -rn '\beval(' src/ --include='*.ts' \
  | grep -v '\.test\.ts' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ eval() found in production code:"
  echo "$VIOLATIONS"
  echo "   Avoid eval — use JSON.parse, structured data, or safe alternatives."
  ERRORS=$((ERRORS + 1))
fi

# 3. Ban new Function() — equivalent to eval
VIOLATIONS=$(grep -rn 'new Function(' src/ --include='*.ts' \
  | grep -v '\.test\.ts' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ new Function() found in production code:"
  echo "$VIOLATIONS"
  echo "   Avoid dynamic code generation — use structured alternatives."
  ERRORS=$((ERRORS + 1))
fi

# 4. Ban `<writer> | grep -q` in hook scripts. Under `set -o pipefail`, grep -q
# exits at the first match, the writer gets SIGPIPE, and the pipeline reports 141.
# On input past the 64 KB pipe buffer the check then reads as "no match" and the
# hook allows a violation. Use `grep -q ... <<<"$var"` instead. A line that
# cannot hit this (file-fed writer) may carry a `# pipefail-ok` comment.
VIOLATIONS=$(grep -rnE '\|[[:space:]]*grep[[:space:]]+-[A-Za-z]*q' hooks/checks hooks/lib --include='*.sh' \
  | grep -v '\.test\.sh' \
  | grep -v 'pipefail-ok' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ '| grep -q' pipeline in hook scripts (SIGPIPE under pipefail):"
  echo "$VIOLATIONS"
  echo "   Use grep -q ... <<<\"\$var\" instead."
  ERRORS=$((ERRORS + 1))
fi

# 4b. Ban `printf|echo ... | grep -q` in hook fixtures (*.test.sh) too, with
# -q anywhere in the flags or as --quiet. Under pipefail, stock macOS grep
# exits at the first match; text over PIPE_BUF (512 bytes) reaches the pipe in
# more than one write, so printf can get SIGPIPE and the assert reads "no
# match" (#2096, #2143). docs/hook-protocol.md "Timing and safety".
VIOLATIONS=$(grep -rnE '(printf|echo)[[:space:]][^|]*\|[[:space:]]*grep([[:space:]]+-[A-Za-z]+)*[[:space:]]+(-[A-Za-z]*q|--quiet)' hooks --include='*.test.sh' \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ 'printf | grep -q' pipeline in hook fixtures (SIGPIPE under pipefail):"
  echo "$VIOLATIONS"
  echo "   Use grep -q ... <<<\"\$var\" instead."
  ERRORS=$((ERRORS + 1))
fi

# 4c. Ban a multi-line awk program piped into `head` in hook scripts. Under
# `set -o pipefail`, once `head` has enough lines it exits, awk gets SIGPIPE
# (141) on output past the pipe buffer, and the hook aborts (#1978). Cap the
# matches awk prints instead (`if (!found) { print ...; found = 1 }`) so awk
# reads all of stdin and exits 0.
VIOLATIONS=$(grep -rnE "^[[:space:]]*' \| head" hooks/checks hooks/lib --include='*.sh' \
  | grep -v '\.test\.sh' \
  | grep -v 'pipefail-ok' \
  || true)

if [ -n "$VIOLATIONS" ]; then
  echo "❌ awk program piped to 'head' in hook scripts (SIGPIPE under pipefail):"
  echo "$VIOLATIONS"
  echo "   Cap the lines awk prints instead of piping to head."
  ERRORS=$((ERRORS + 1))
fi

# 5. Ban a grep or rg pattern that starts with `-` and no `-e`/`--` before it.
# The tool parses it as an option, exits 2, and the guarded branch never runs
# (for example `grep -qE '--body-file'`). Use `grep -qE -e '--body-file'`.
# Three forms are checked in hook scripts:
#   a. a quoted literal: grep -q '-x' / rg '-x'
#   b. an unquoted literal right before a here-string: grep -q -x <<<"$s"
#      (an option there would leave grep without a pattern, so it is the pattern)
#   c. a variable whose assignment in the same file starts with `-`:
#      RE='-x'; grep -q "$RE" <<<"$s"
DASH_HOOK_FILES=$(grep -rlE "(grep|rg)[[:space:]]" hooks/checks hooks/lib --include='*.sh' 2>/dev/null | grep -v '\.test\.sh' || true)
VIOLATIONS=""
for f in $DASH_HOOK_FILES; do
  found=$(grep -nE "(^|[^A-Za-z_-])(grep|rg)[[:space:]]+(-[A-Za-z]+[[:space:]]+)*(['\"]-|-[^[:space:]]+[[:space:]]*<<<)" "$f" \
    | grep -vE "[[:space:]]-[A-Za-z]*e[[:space:]]+['\"]?-|[[:space:]]--[[:space:]]+['\"]?-" || true)
  for var in $(grep -oE "^[[:space:]]*(readonly[[:space:]]+|local[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=['\"]-" "$f" \
    | sed -E "s/^[[:space:]]*(readonly[[:space:]]+|local[[:space:]]+)?//; s/=.*//" || true); do
    found="$found
$(grep -nE "(^|[^A-Za-z_-])(grep|rg)[[:space:]]+(-[A-Za-z]+[[:space:]]+)*\"?\\\$\{?$var\b" "$f" \
  | grep -vE "[[:space:]]-[A-Za-z]*e[[:space:]]+\"?\\\$|[[:space:]]--[[:space:]]+\"?\\\$" || true)"
  done
  found=$(printf '%s\n' "$found" | grep -v '^$' | sed "s|^|$f:|" || true)
  [ -n "$found" ] && VIOLATIONS="$VIOLATIONS$found
"
done

if [ -n "$VIOLATIONS" ]; then
  echo "❌ grep/rg pattern starting with '-' and no -e (parsed as an option):"
  printf '%s' "$VIOLATIONS"
  echo "   Use grep -e '-pattern' (or rg -e) instead."
  ERRORS=$((ERRORS + 1))
fi

# 6. Ban a JSON default written as "${VAR:-{}}". Bash ends the default at the
# first "}", so a set VAR gets a stray "}" appended. Write "${VAR:-{\}}".
VIOLATIONS=$(grep -rnF ':-{}}' hooks/checks hooks/lib --include='*.sh' \
  | grep -v '\.test\.sh' \
  || true)
if [ -n "$VIOLATIONS" ]; then
  echo "❌ JSON default \"\${VAR:-{}}\" appends a stray } when VAR is set:"
  echo "$VIOLATIONS"
  echo "   Write \"\${VAR:-{\\}}\" instead."
  ERRORS=$((ERRORS + 1))
fi

# 7. Use the hook's jq resolver so DOTFILES_JQ works without jq on PATH.
VIOLATIONS=$(grep -nE --exclude='*.test.sh' \
  '(^|[|;&]|\$\()[[:blank:]]*((if|elif|then|else|do|!|command|exec)[[:blank:]]+)*jq([[:blank:]<>)]|$)' \
  hooks/checks/*.sh \
  | grep -vE '^[^:]+:[0-9]+:[[:blank:]]*#' \
  || true)
if [ -n "$VIOLATIONS" ]; then
  echo "❌ Bare jq calls in hook scripts:"
  echo "$VIOLATIONS"
  echo "   Use hook_jq from hooks/lib/stdin-json.sh."
  ERRORS=$((ERRORS + 1))
fi

if [ "$ERRORS" -gt 0 ]; then
  echo ""
  echo "Security lint failed with $ERRORS violation(s)."
  exit 1
fi

echo "✓ Security lint: no restricted patterns in production code"
