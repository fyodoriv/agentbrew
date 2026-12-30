#!/usr/bin/env bash
# A judged folder renamed after round 1 (issue #3222): only a declared and
# proven rename lets the next round run.
# Usage: bash hooks/lib/goal-moved.test.sh
set -uo pipefail
LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/goal-moved.XXXXXX")" || exit 1
trap 'rm -rf "$T"' EXIT
export RUN_GOAL_STATE_DIR="$T/state" RUN_GOAL_JUDGE_DIR="$T/judges" RUN_GOAL_STATE_RACY=0
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
unset GOAL_STATE_TOKEN GOAL_CONTRACT_SHA GOAL_RUBRIC_SHA
mkdir -p "$RUN_GOAL_STATE_DIR" "$RUN_GOAL_JUDGE_DIR"
PASS=0
FAIL=0
check() { # label, command...
  local label="$1"; shift
  if "$@"; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); echo "  FAIL: $label" >&2; fi
}
printf '# ja\n\nField: testing\nApplies: a standard\nRubric:\n- Correct: strict; capped at 6 on a gap.\n- Safe: strict; capped at 5 on a hole.\n- Clear: strict; capped at 6 on a mismatch.\nScale: lowest line after caps.\n' >"$RUN_GOAL_JUDGE_DIR/ja.md"

new_repo() { # dir, content
  mkdir -p "$1" && git -C "$1" init -q && printf '%s\n' "$2" >"$1/app.txt" &&
    git -C "$1" add app.txt && git -C "$1" commit -qm "$2"
}
# One goal per case: round 1 has run on $A. A space in every path.
start() { # name
  W="$T/$1 work"; A="$W/old app"; B="$W/new app"; C="$RUN_GOAL_STATE_DIR/$1.contract.md"
  new_repo "$A" "$1"
  mkdir -p "$A/part"; echo part >"$A/part/p.txt"
  git -C "$A" add part && git -C "$A" commit -qm part
  printf 'Judges: ja\nJudged paths: %s\n' "$A" >"$C"
  printf '%s\n' 'Verify the app.' >"$RUN_GOAL_STATE_DIR/$1.owner.md"
  round1="$(prompt 2>&1)" || { echo "  FAIL: round 1 of $1: $round1" >&2; FAIL=$((FAIL + 1)); }
}
declare_move() { printf 'Judged path moved: %s -> %s\n' "$1" "$2" >>"$C"; }
prompt() { bash "$LIB/goal-judge-prompt.sh" "$C" ja; }
run() { OUT="$(prompt 2>"$T/err")"; RC=$?; ERR="$(<"$T/err")"; }
file_sha() { bash "$LIB/goal-state.sh" --file-sha "$C"; }
blocked() { # label, text the message must hold
  run
  check "$1: exit 2" test "$RC" = 2
  check "$1: the message says why" grep -qF -- "$2" <<<"$ERR"
}
judged() { grep -qxF -- "- $1" <<<"$OUT"; }

start proven
sha1="$(file_sha)"
mv "$A" "$B"; declare_move "$A" "$B"
run
check "a declared, proven rename exits 0" test "$RC" = 0
check "the new path is judged" judged "$B"
check "the old path is not listed" bash -c '! grep -qxF -- "- $1" <<<"$2"' _ "$A" "$OUT"
check "the declaration does not change the frozen contract hash" test "$(file_sha)" = "$sha1"
check "the judges do not read the raw declaration" bash -c '! grep -qF "Judged path moved:" <<<"$1"' _ "$OUT"
check "the paths file keeps its format" grep -qxF -- "- $A" "$RUN_GOAL_STATE_DIR/proven.paths"
printf 'J\tm\tja\tgs3-x\t%s\n' "$(printf 'Score: 8/10' | base64)" >"$T/rows"
ov="$(GOAL_STATE_TOKEN=gs3-x bash "$LIB/goal-overseer-prompt.sh" "$C" - <"$T/rows" 2>&1)"
check "the overseer is shown the new path" grep -qxF -- "- $B" <<<"$ov"
# A second rename in a later round follows the chain.
mv "$B" "$W/third app"; declare_move "$B" "$W/third app"
run
check "a chain of two proven renames exits 0" test "$RC" = 0
check "the last path is judged" judged "$W/third app"

start silent
mv "$A" "$B"
blocked "no declaration" "judged path missing: $A"
check "no declaration: the message names the new line" grep -qF "Judged path moved: <old> -> <new>" <<<"$ERR"

start other
mv "$A" "$W/kept"; new_repo "$B" unrelated; declare_move "$A" "$B"
blocked "another repository" "not the same folder"

start part
mv "$A" "$W/kept"; mv "$W/kept/part" "$B"; declare_move "$A" "$B"
blocked "only a part of the old folder" "not the top of a git repository"

start empty
mv "$A" "$W/kept"; mkdir -p "$B"; git -C "$B" init -q; declare_move "$A" "$B"
blocked "an empty new repository" "not the top of a git repository"

# Same root commit, another folder: the root commit alone would pass this.
start copy
cp -R "$A" "$B"; mv "$A" "${A}.gone"; declare_move "$A" "$B"
blocked "a copy with the same root commit" "not the same folder"

start clone
git clone -q "$A" "$B"; mv "$A" "${A}.gone"; declare_move "$A" "$B"
blocked "a clone with the same root commit" "not the same folder"

start stays
new_repo "$B" stays; declare_move "$A" "$B"
blocked "the old path still exists" "still exists"

start twice
mv "$A" "$B"; declare_move "$A" "$B"; declare_move "$A" "$W/else"
blocked "two declarations for one old path" "two declarations"

start linked
mv "$A" "$W/kept"; ln -s "$W/kept" "$B"; declare_move "$A" "$B"
blocked "a symlink as the new path" "not the top of a git repository"

# The way out the message gives must work: line removed, folder back.
start back
token="$(bash "$LIB/goal-state.sh" "$C")"
mv "$A" "$B"; declare_move "$A" "$B"; mv "$B" "$A"
blocked "moved back, line kept" "remove the 'Judged path moved:' line"
grep -v '^Judged path moved:' "$C" >"$C.new" && mv "$C.new" "$C"
run
check "moved back, line removed: exit 0" test "$RC" = 0
check "moved back: the state token is the one from before the rename" test "$(bash "$LIB/goal-state.sh" "$C")" = "$token"

# A proof child starts only for a folder that can be the top of a repository.
start starts
for f in one two three; do echo "$f" >"$W/$f.md"; done
printf 'Judges: ja\nJudged paths: %s, %s, %s, %s, %s\n' "$A" "$W/one.md" "$W/two.md" "$W/three.md" "$A/part" >"$C"
mkdir -p "$T/bin"
printf '#!%s\ncase "$*" in *" --proof "*) echo x >>"%s" ;; esac\nexec "%s" "$@"\n' "$BASH" "$T/proofs" "$BASH" >"$T/bin/bash"
chmod +x "$T/bin/bash"
counted() { : >"$T/proofs"; PATH="$T/bin:$PATH" "$BASH" "$LIB/goal-judge-prompt.sh" "$C" ja >/dev/null 2>&1 && wc -l <"$T/proofs" | tr -d ' '; }
rm -f "$RUN_GOAL_STATE_DIR/starts.paths" "$RUN_GOAL_STATE_DIR/starts.pathids"
check "the first run starts one proof child" test "$(counted)" = 1
check "a later run starts none" test "$(counted)" = 0

start older
rm -f "$RUN_GOAL_STATE_DIR/older.pathids"
mv "$A" "$B"; declare_move "$A" "$B"
blocked "a goal with no saved proof" "no saved proof"
check "a goal with no saved proof gets one line with the way out" bash -c \
  'test "$(printf "%s\n" "$1" | wc -l | tr -d " ")" = 1 && grep -q "partly met" <<<"$1"' _ "$ERR"

echo "goal-moved: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
