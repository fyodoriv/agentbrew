#!/bin/bash
# Test fixture for checks/owner-review-pr-needs-ask.sh
#
# Stop hook: blocks when this session created or edited a PR marked for the
# owner's review and never asked the owner about it (AskUserQuestion naming the
# PR, or a final "Needed from you" line naming it). Gives up after three blocks.
# Run: `bash owner-review-pr-needs-ask.test.sh`

set -uo pipefail

HERE="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")"
SCRIPT="$HERE/owner-review-pr-needs-ask.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
DOTFILES_JQ="$(command -v jq)"
export DOTFILES_JQ
export HOME="$TMP/home" XDG_STATE_HOME="$TMP/state"
mkdir -p "$HOME" "$XDG_STATE_HOME"
unset HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK BASH_ENV ENV
# Fake gh: `gh pr view <ref> --json state -q .state` prints MERGED for a PR in
# $MOCK_GH_MERGED, else OPEN; MOCK_GH_FAIL=1 fails like an offline gh.
mkdir -p "$TMP/bin"
cat >"$TMP/bin/gh" <<'EOF'
#!/bin/bash
[ "${MOCK_GH_FAIL:-0}" = 1 ] && exit 1
ref="${3:-}"
n="${ref##*/}"
case " ${MOCK_GH_MERGED:-} " in *" $n "*) echo MERGED ;; *) echo OPEN ;; esac
EOF
chmod +x "$TMP/bin/gh"
# DOTFILES_DIR keeps the hook's PATH bootstrap from putting dotfiles/bin (a
# real gh shim) ahead of the fake.
export PATH="$TMP/bin:$PATH" DOTFILES_DIR="$TMP"
PASS=0
FAIL=0
FAIL_DETAILS=()

check() { # $1 label, $2 condition result (0 = pass)
  if [ "$2" = "0" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1")
  fi
}

user() { printf '{"type":"user","message":{"role":"user","content":"%s"}}\n' "$1"; }
call() { # $1 id, $2 tool, $3 input json
  printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"%s","name":"%s","input":%s}]}}\n' "$1" "$2" "$3"
}
result() { # $1 id, $2 text
  printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","content":"%s"}]}}\n' "$1" "$2"
}
say() { printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\n' "$1"; }
run_hook() { # $1 transcript, $2 session id; prints "rc|stderr"
  local err rc
  err="$(printf '{"hook_event_name":"Stop","session_id":"%s","transcript_path":"%s","stop_hook_active":false,"cwd":"%s"}' "$2" "$1" "$TMP" | bash "$SCRIPT" 2>&1 >/dev/null)"
  rc=$?
  printf '%s|%s' "$rc" "$err"
}
CREATE='{"command":"gh pr create --title \"feat: jail\" --body \"Needs owner review (privacy). Draft only.\""}'

# 1. A marked PR, never asked → block, names the PR.
T1="$TMP/t1.jsonl"
{ user "port the jail"; call c1 Bash "$CREATE"; result c1 "https://github.com/o/r/pull/381"; say "Opened the PR."; } >"$T1"
OUT="$(run_hook "$T1" s1)"
check "Test 1a never asked → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"
check "Test 1b names the PR" "$(case "$OUT" in (*"#381"*AskUserQuestion*) echo 0 ;; (*) echo 1 ;; esac)"

# 2. Asked with AskUserQuestion naming the PR → allow.
T2="$TMP/t2.jsonl"
{ cat "$T1"; call q1 AskUserQuestion '{"questions":[{"question":"Approve PR #381 (jail stop guard)?","header":"PR 381","options":[{"label":"Approve","description":"merge"},{"label":"Reject","description":"change"}],"multiSelect":false}]}'; } >"$T2"
OUT="$(run_hook "$T2" s2)"
check "Test 2 asked with AskUserQuestion → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

bold="$TMP/bold.jsonl"
{
  user "Prepare a review"
  call p1 Bash "$CREATE"
  result p1 "https://github.com/example/demo/pull/42"
  call r1 Bash '{"command":"gh api repos/example/demo/pulls/42/reviews -X POST"}'
  result r1 '{\"state\":\"PENDING\",\"id\":7}'
  call q1 AskUserQuestion '{"questions":[{"question":"Should I submit the review on PR **#42**?"}]}'
  result q1 "no"
} >"$bold"
OUT="$(run_hook "$bold" bold)"
check "Declined review with a bold PR number → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 3. A question about another PR does not count (#38 is not #381, #3810 is not #381).
T3="$TMP/t3.jsonl"
{ cat "$T1"; call q2 AskUserQuestion '{"questions":[{"question":"Approve #38 or #3810?"}]}'; } >"$T3"
OUT="$(run_hook "$T3" s3)"
check "Test 3 a question naming other PRs → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 4. A PR without the owner-review marking → allow.
T4="$TMP/t4.jsonl"
{ user "fix"; call c2 Bash '{"command":"gh pr create --title \"fix: typo\" --body \"Summary\""}'; result c2 "https://github.com/o/r/pull/12"; } >"$T4"
OUT="$(run_hook "$T4" s4)"
check "Test 4 unmarked PR → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 5. Unattended hand-over: the last message names the PR in its Needed-from-you line → allow.
T5="$TMP/t5.jsonl"
{ cat "$T1"; say "Done.\n**Needed from you:** review PR #381 (privacy) and say approve or reject."; } >"$T5"
OUT="$(run_hook "$T5" s5)"
check "Test 5 Needed-from-you line names the PR → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 6. An older Needed-from-you line does not count once a later message drops it.
T6="$TMP/t6.jsonl"
{ cat "$T5"; say "All done."; } >"$T6"
OUT="$(run_hook "$T6" s6)"
check "Test 6 only the last message counts → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 7. gh pr edit N with a marked body → the number comes from the command.
T7="$TMP/t7.jsonl"
{ user "mark it"; call e1 Bash '{"command":"gh pr edit 372 --title \"Needs owner review (privacy): render\""}'; result e1 "https://github.com/o/r/pull/372"; } >"$T7"
OUT="$(run_hook "$T7" s7)"
check "Test 7 gh pr edit marked → block naming #372 ($OUT)" "$(case "$OUT" in (2\|*"#372"*) echo 0 ;; (*) echo 1 ;; esac)"

# 8. Gives up after three blocks in one session, then allows.
for _ in 1 2 3; do run_hook "$T1" s8 >/dev/null; done
OUT="$(run_hook "$T1" s8)"
check "Test 8 fourth stop after three blocks → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 9. Bypass and a missing transcript allow.
OUT="$(HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1 run_hook "$T1" s9)"
check "Test 9a bypass → allow" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
OUT="$(run_hook "$TMP/missing.jsonl" s9)"
check "Test 9b no transcript → allow" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 10. A --body-file body marked for the owner → block.
printf 'Summary\nNeeds owner review (privacy).\n' >"$TMP/body.md"
T10="$TMP/t10.jsonl"
{ user "x"; call b1 Bash "{\"command\":\"gh pr create --title t --body-file $TMP/body.md\"}"; result b1 "https://github.com/o/r/pull/5"; } >"$T10"
OUT="$(run_hook "$T10" s10)"
check "Test 10 --body-file marked → block naming #5 ($OUT)" "$(case "$OUT" in (2\|*"#5"*) echo 0 ;; (*) echo 1 ;; esac)"

# 11. A negated marking does not count → allow.
T11="$TMP/t11.jsonl"
{ user "x"; call n1 Bash '{"command":"gh pr edit 7 --body \"This does not need the owner review; routine fix.\""}'; result n1 "ok"; } >"$T11"
OUT="$(run_hook "$T11" s11)"
check "Test 11 negated marking → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 12. Two PRs created in one command → both named.
T12="$TMP/t12.jsonl"
{ user "x"; call m1 Bash "$CREATE"; result m1 "https://github.com/o/r/pull/1\nhttps://github.com/o/r/pull/2"; } >"$T12"
OUT="$(run_hook "$T12" s12)"
check "Test 12 chained create → names #1 and #2 ($OUT)" "$(case "$OUT" in (2\|*"#1, #2"*) echo 0 ;; (*) echo 1 ;; esac)"

# 13. After giving up, a new unasked PR blocks again.
for _ in 1 2 3 4; do run_hook "$T1" s13 >/dev/null; done
T13="$TMP/t13.jsonl"
{ cat "$T1"; call c9 Bash "$CREATE"; result c9 "https://github.com/o/r/pull/99"; } >"$T13"
OUT="$(run_hook "$T13" s13)"
check "Test 13 new PR after give-up → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 14. "PR 381" without a hash counts as naming it.
T14="$TMP/t14.jsonl"
{ cat "$T1"; call q3 AskUserQuestion '{"questions":[{"question":"Approve PR 381?"}]}'; } >"$T14"
OUT="$(run_hook "$T14" s14)"
check "Test 14 'PR 381' in the ask → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# Owner rule 2026-11-30: a PR that waits on the owner gets a merge-approval
# ask right away; a final report must never leave it as "ready for review".
TR="$TMP/tr.jsonl"
{ user "ship the fix"; call r1 Bash '{"command":"gh pr create --title \"fix: x\" --body \"Fixes x.\""}'; result r1 "https://github.com/o/r/pull/500"; say "PR #500 is ready for review."; } >"$TR"
OUT="$(run_hook "$TR" s15)"
check "Test 15a 'ready for review' with no ask → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"
check "Test 15b the block asks for merge approval with a one-tap answer" "$(case "$OUT" in (*"merge approval"*"one-tap"*) echo 0 ;; (*) echo 1 ;; esac)"
T16="$TMP/t16.jsonl"
{ cat "$TR"; call q16 AskUserQuestion '{"questions":[{"question":"Merge PR #500 now that checks are green?","options":[{"label":"Merge"},{"label":"Not yet"}]}]}'; } >"$T16"
OUT="$(run_hook "$T16" s16)"
check "Test 16 a merge-approval AskUserQuestion → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T17="$TMP/t17.jsonl"
{ cat "$TR"; call w17 mcp__ccd_turn__wrap_up '{"recap":"PR #500 is open.","ask":"Merge PR #500?","actions":[{"label":"Merge it"}]}'; } >"$T17"
OUT="$(run_hook "$T17" s17)"
check "Test 17 a wrap-up ask with a button → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T18="$TMP/t18.jsonl"
{ user "ship the fix"; say "PR #500 is ready for review.\nNeeded from you: merge approval for PR #500."; } >"$T18"
OUT="$(run_hook "$T18" s18)"
check "Test 18 a Needed-from-you line → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T19="$TMP/t19.jsonl"
{ user "ship the fix"; say "The draft is not ready for review yet; CI is red."; } >"$T19"
OUT="$(run_hook "$T19" s19)"
check "Test 19 'not ready for review' → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T20="$TMP/t20.jsonl"
{ user "ship the fix"; say "Awaiting your approval to merge PR #500."; } >"$T20"
OUT="$(run_hook "$T20" s20)"
check "Test 20 'awaiting your approval' with no ask → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 21. `--body-file -` reads the body from stdin (a heredoc in the command). The
# hook once took that "-" for its own "the command is marked" sentinel, so
# every stdin body counted as marked.
T21="$TMP/t21.jsonl"
{ user "x"; call s21 Bash '{"command":"gh pr create --title t --body-file - <<EOF\n## Summary\nRoutine fix.\nEOF"}'; result s21 "https://github.com/o/r/pull/77"; say "Merged."; } >"$T21"
OUT="$(run_hook "$T21" s21)"
check "Test 21a unmarked stdin body → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T22="$TMP/t22.jsonl"
{ user "x"; call s22 Bash '{"command":"gh pr create --title t --body-file - <<EOF\nNeeds owner review (privacy).\nEOF"}'; result s22 "https://github.com/o/r/pull/78"; say "Opened."; } >"$T22"
OUT="$(run_hook "$T22" s22)"
check "Test 21b marked stdin body → block naming #78 ($OUT)" "$(case "$OUT" in (2\|*"#78"*) echo 0 ;; (*) echo 1 ;; esac)"

# 22. Issue #1535 replay: one session flagged #7 and #12 (fake numbers from
# its own test fixtures) and #334 and #337 (merged earlier; their bodies only
# quote the marker). Only a command that runs `gh` counts, and a merged PR is
# never flagged.
bashj() { # $1 id, $2 command; builds the JSON with jq so quotes nest safely
  jq -nc --arg id "$1" --arg cmd "$2" '{type:"assistant",message:{role:"assistant",content:[{type:"tool_use",id:$id,name:"Bash",input:{command:$cmd}}]}}'
}
printf 'The hook matches "needs owner review" in a PR body.\n' >"$TMP/quote.md"
T22R="$TMP/t22r.jsonl"
{
  user "fix the hook"
  bashj f1 "printf '%s\n' '{\"command\":\"gh pr edit 12 --title \\\"Needs owner review\\\"\"}' >\"\$TMP/t.jsonl\""
  result f1 "https://github.com/o/r/pull/12"
  bashj f2 "cat >\"\$TMP/t2.jsonl\" <<'EOF'
{\"command\":\"gh pr create --body \\\"needs owner review\\\"\"}
EOF
bash hooks/checks/owner-review-pr-needs-ask.test.sh"
  result f2 "https://github.com/o/r/pull/7"
  bashj f3 "gh pr edit 334 --body-file $TMP/quote.md"
  result f3 "https://github.com/o/r/pull/334"
  bashj f4 "gh pr edit 337 --body-file $TMP/quote.md"
  result f4 "https://github.com/o/r/pull/337"
  say "Done."
} >"$T22R"
OUT="$(MOCK_GH_MERGED="334 337" run_hook "$T22R" s22r)"
check "Test 22a #1535 replay → no PR flagged ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
# A real command after a fixture still counts, also behind `&&` and env vars.
T22S="$TMP/t22s.jsonl"
{ user "x"; bashj g1 "cd repo && GH_PROMPT_DISABLED=1 gh pr edit 41 --title \"Needs owner review (privacy)\""; result g1 "https://github.com/o/r/pull/41"; } >"$T22S"
OUT="$(run_hook "$T22S" s22s)"
check "Test 22b real gh behind && and env → block naming #41 ($OUT)" "$(case "$OUT" in (2\|*"#41"*) echo 0 ;; (*) echo 1 ;; esac)"
# The same PR still blocks while it is open.
OUT="$(MOCK_GH_MERGED="" run_hook "$T22S" s22t)"
check "Test 22c an open PR is still flagged ($OUT)" "$(case "$OUT" in (2\|*"#41"*) echo 0 ;; (*) echo 1 ;; esac)"
# gh failing (offline) keeps the flag: unknown state is not merged.
OUT="$(MOCK_GH_FAIL=1 run_hook "$T22S" s22u)"
check "Test 22d gh failure keeps the flag ($OUT)" "$(case "$OUT" in (2\|*"#41"*) echo 0 ;; (*) echo 1 ;; esac)"
OUT="$(MOCK_GH_MERGED="41" run_hook "$T22S" s22v)"
check "Test 22e a merged PR is not flagged ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# #1960: the transcript contains shell text, not expanded arguments.
export TMPDIR="$TMP"
cp "$TMP/body.md" "$HOME/body with spaces.md"
cp "$TMP/body.md" "$HOME/body.md"
printf "This does not need the owner's review.\n" >"$TMP/negated.md"
body_case() { # label, flags, expected exit
  bashj body "gh pr edit 1960 $2" >"$TMP/body.jsonl"
  OUT="$(run_hook "$TMP/body.jsonl" "body-$1")"
  check "$1 expected $3 ($OUT)" "$([ "${OUT%%|*}" = "$3" ] && echo 0 || echo 1)"
}
# shellcheck disable=SC2016
{
  body_case short "-F $TMP/body.md" 2
  body_case temp '--body-file "$TMPDIR/body.md"' 2
  body_case cat "--body \"\$(cat $TMP/body.md)\"" 2
  body_case relative '--body "$(cat body.md)"' 2
  body_case home '-F "${HOME}/body with spaces.md"' 2
  body_case tilde '--body-file ~/body.md' 2
  body_case literal "--body-file '\$TMPDIR/body.md'" 0
  body_case quoted-cat "--body '\$(cat $TMP/body.md)'" 0
  body_case missing '-F "$TMPDIR/missing.md"' 0
  body_case negated '-F "$TMPDIR/negated.md"' 0
  body_case chained "--title docs && grep -F $TMP/body.md" 0
  body_case quoted "--title 'use -F $TMP/body.md here'" 0
  body_case stdin '-F -' 0
}

# 23. Issue #2381: gh global flags (-R X, --repo X, --repo=X, --flag[=value])
# between gh and pr must not hide a PR create or edit from the hook.
expect_pr_block() { # label, session, pr number, expected exit, transcript
  local rc
  OUT="$(run_hook "$5" "$2")"
  rc="${OUT%%|*}"
  if [ "$rc" = "$4" ] && { [ "$4" = 0 ] || [[ "$OUT" == *"#$3"* ]]; }; then
    check "$1 ($OUT)" 0
  else
    check "$1 ($OUT)" 1
  fi
}
flag_create() { # label, flags, body, expected exit
  local id="fc-$1"
  {
    user "x"
    bashj "$id" "gh $2 pr create --title t --body \"$3\""
    result "$id" "https://github.com/o/r/pull/2381"
  } >"$TMP/flag.jsonl"
  expect_pr_block "$1 expected $4 naming #2381" "flag-$1" 2381 "$4" "$TMP/flag.jsonl"
}
flag_create short-repo '-R o/r' 'Needs owner review (privacy).' 2
flag_create long-repo '--repo o/r' 'Needs owner review (privacy).' 2
flag_create repo-equals '--repo=o/r' 'Needs owner review (privacy).' 2
flag_create other-flag '--hostname=github.com --repo=o/r' 'Needs owner review (privacy).' 2
flag_create short-attached '-Ro/r' 'Needs owner review (privacy).' 2
flag_create quoted-rule '-R o/r' "The rule asks for the owner's review or approval before merge." 0
flag_create marker-line '-R o/r' $'## Summary\nRoutine update.\n\n**Needs owner review**: privacy.' 2
flag_create numbered-marker '-R o/r' '1. **Needs owner review**' 2
flag_create heading-marker '-R o/r' "## Owner's review required" 2
flag_create unmarked '--repo=o/r' 'Routine fix.' 0
flag_create negated '-R o/r' "This does not need the owner's review." 0

for form in '-R o/r' '--repo o/r' '--repo=o/r'; do
  slug="${form//[^A-Za-z0-9]/-}"
  {
    user "x"
    bashj "ff-$slug" "gh $form pr create --title t --body-file $TMP/body.md"
    result "ff-$slug" "https://github.com/o/r/pull/2382"
  } >"$TMP/flag-file.jsonl"
  expect_pr_block "$form pr create --body-file expected 2 naming #2382" "flag-file-$slug" 2382 2 "$TMP/flag-file.jsonl"
done

# The PR number comes from the edit command even without a /pull/ URL.
for form in '-R o/r' '--repo o/r' '--repo=o/r'; do
  slug="${form//[^A-Za-z0-9]/-}"
  {
    user "x"
    bashj "fe-$slug" "gh $form pr edit 2383 --body-file $TMP/body.md"
    result "fe-$slug" "ok"
  } >"$TMP/flag-edit.jsonl"
  expect_pr_block "$form pr edit 2383 --body-file expected 2 naming #2383" "flag-edit-$slug" 2383 2 "$TMP/flag-edit.jsonl"
done

for form in 'pr -R o/r edit' 'pr --repo o/r edit' 'pr --repo=o/r edit' 'pr edit -R o/r'; do
  slug="${form//[^A-Za-z0-9]/-}"
  {
    user "x"
    bashj "fx-$slug" "gh $form 2386 --body-file $TMP/body.md"
    result "fx-$slug" "ok"
  } >"$TMP/flag-edit-pos.jsonl"
  expect_pr_block "gh $form 2386 expected 2 naming #2386" "flag-edit-pos-$slug" 2386 2 "$TMP/flag-edit-pos.jsonl"
done

{
  user "x"
  bashj fc-mid 'gh pr --repo=o/r create --title t --body-file '"$TMP/body.md"
  result fc-mid "https://github.com/o/r/pull/2387"
} >"$TMP/flag-create-mid.jsonl"
expect_pr_block "gh pr --repo=o/r create expected 2 naming #2387" flag-create-mid 2387 2 "$TMP/flag-create-mid.jsonl"

# A heredoc stdin body still reaches the marker check behind a global flag.
T_FLAG_HD="$TMP/flag-heredoc.jsonl"
{
  user "x"
  bashj hd 'gh -R o/r pr create --title t --body-file - <<EOF
Needs owner review (privacy).
EOF'
  result hd "https://github.com/o/r/pull/2384"
} >"$T_FLAG_HD"
expect_pr_block "global flag with stdin heredoc expected 2 naming #2384" flag-heredoc 2384 2 "$T_FLAG_HD"

{
  user "x"
  bashj pipe "cat <<'EOF' | gh pr edit 42 -F -
Needs owner review (privacy).
EOF"
  result pipe "ok"
} >"$TMP/pipe-body.jsonl"
expect_pr_block "a piped owner-review body blocks" "pipe-body" 42 2 "$TMP/pipe-body.jsonl"

# Quoted text that only mentions a flagged gh pr command is not a command.
T_FLAG_QUOTE="$TMP/flag-quote.jsonl"
{
  user "x"
  bashj fq 'echo "gh -R o/r pr create --body \"Needs owner review\""'
  result fq "https://github.com/o/r/pull/2385"
} >"$T_FLAG_QUOTE"
OUT="$(run_hook "$T_FLAG_QUOTE" flag-quote)"
check "quoted flagged gh pr mention expected 0 ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# Claude Code writes copies of messages as api-request-blob rows (#2524). This
# hook needs no row filter: the last reply comes from assistant rows only, and
# a repeated call collapses by id.
copy() { jq -c '{type:"api-request-blob",hash:"h",sessionId:"s",message}'; }
T_BLOB="$TMP/blob.jsonl"
{
  user "ship the fix"
  say "All done."
  say "PR #500 is ready for review." | copy
} >"$T_BLOB"
OUT="$(run_hook "$T_BLOB" s-blob)"
check "a copied ready report is not the last reply ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
T_BLOB2="$TMP/blob2.jsonl"
{ cat "$T1"; grep -F '"tool_' "$T1" | copy; } >"$T_BLOB2"
OUT="$(run_hook "$T_BLOB2" s-blob2)"
check "copied calls keep one block that names the PR once ($OUT)" "$([ "${OUT%%|*}" = 2 ] && [ "$(grep -o '#381' <<<"$OUT" | wc -l | tr -d ' ')" = "$(run_hook "$T1" s-blob3 | grep -o '#381' | wc -l | tr -d ' ')" ] && echo 0 || echo 1)"

# Issue #3098 case 3: "ready for review" with nothing to merge does not stop.
n=0
for text in "The travel plan is ready for review in docs/trip.md." \
  "The visa form is filled in and ready for your review. I did not press Submit." \
  "PR 88 from Sam is still waiting for review from the platform team." \
  "Your refund is awaiting approval by the bank."; do
  n=$((n + 1))
  { user "x"; say "$text"; } >"$TMP/nopr.jsonl"
  OUT="$(run_hook "$TMP/nopr.jsonl" "nopr$n")"
  check "no PR of this session → allow: $text ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
done
# Each way a session owns a PR still stops.
n=0
for command in "gh pr create --fill" "gh pr ready 500" "gh -R o/r pr edit 500 --title x" "gh pr merge 500 --auto"; do
  n=$((n + 1))
  { user "x"; bashj own "$command"; result own ok; say "The change is ready for review."; } >"$TMP/own.jsonl"
  OUT="$(run_hook "$TMP/own.jsonl" "own$n")"
  check "own PR by '$command' → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"
done
{ user "x"; call mc mcp__github__create_pull_request '{"title":"x"}'; result mc ok; say "Awaiting your review."; } >"$TMP/own.jsonl"
OUT="$(run_hook "$TMP/own.jsonl" own-mcp)"
check "own PR by an MCP tool → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"
# A create call that failed made no PR.
failed() { # $1 id
  printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","is_error":true,"content":"Exit code 1"}]}}\n' "$1"
}
{ user "x"; bashj bad "gh pr create --fill"; failed bad; say "The change is ready for review."; } >"$TMP/bad.jsonl"
OUT="$(run_hook "$TMP/bad.jsonl" bad-bash)"
check "a failed gh pr create → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
{ user "x"; call bm mcp__github__create_pull_request '{"title":"x"}'; failed bm; say "Awaiting your review."; } >"$TMP/bad.jsonl"
OUT="$(run_hook "$TMP/bad.jsonl" bad-mcp)"
check "a failed MCP create → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

echo ""
echo "owner-review-pr-needs-ask.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0
