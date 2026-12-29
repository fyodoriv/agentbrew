#!/bin/bash
# Fixture test for tasks-md-backend-guard.sh.
set -euo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tasks-md-backend-guard.sh"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
jq_bin="$(command -v jq)"

make_repo() {
  local dir="$fixture/$1"
  mkdir -p "$dir/.git" "$dir/nested"
  printf '%s\n' "$dir"
}

run_case() {
  local label="$1" tool="$2" repo="$3" file="$4" expected="$5" message="${6:-}"
  local payload output rc=0
  payload=$("$jq_bin" -nc --arg tool "$tool" --arg file "$file" --arg cwd "$repo" \
    '{hook_event_name:"PreToolUse",tool_name:$tool,cwd:$cwd,tool_input:
      (if $tool == "Bash" then {command:$file} else {file_path:$file} end)}')
  output=$(env -u HOOK_BYPASS_TASKS_MD_BACKEND_GUARD HOOK_DECISIONS_LOG="$fixture/decisions.jsonl" \
    /bin/bash "$script" <<<"$payload" 2>&1) || rc=$?
  if [[ "$rc" != "$expected" ]]; then
    printf '%s: expected exit %s, received %s: %s\n' "$label" "$expected" "$rc" "$output" >&2
    exit 1
  fi
  if [[ -n "$message" && "$output" != *"$message"* ]]; then
    printf '%s: missing message %s in: %s\n' "$label" "$message" "$output" >&2
    exit 1
  fi
  printf '%s: exit %s\n' "$label" "$rc"
}

issues="$(make_repo issues)"
printf 'skills: []\ntask_backend: github-issues\nrepo: owner/repo\n' > "$issues/Agentfile.yaml"
run_case "Write to TASKS.md in a github-issues repo" Write "$issues" "$issues/TASKS.md" 2 "gh issue create"
run_case "Relative Edit in a github-issues repo" Edit "$issues" TASKS.md 2 "--label tasks.md"
run_case "Nested TASKS.md in a github-issues repo" Edit "$issues" "$issues/nested/TASKS.md" 2 "github-issues"
run_case "Other file in a github-issues repo" Write "$issues" "$issues/README.md" 0
run_case "Read-only tool" Bash "$issues" "$issues/TASKS.md" 0

jira="$(make_repo jira)"
mkdir -p "$jira/.agents"
printf 'task_backend: jira\njira_project: PROJ\n' > "$jira/.agents/tasks.config.yaml"
run_case "Edit TASKS.md in a jira repo" Edit "$jira" "$jira/TASKS.md" 2 "Jira"

legacy="$(make_repo legacy)"
printf '{"backend":"github-issues"}\n' > "$legacy/.tasksmd.json"
run_case "Legacy .tasksmd.json github-issues" Write "$legacy" "$legacy/TASKS.md" 2 "gh issue create"

file_repo="$(make_repo file)"
printf 'skills: []\n' > "$file_repo/Agentfile.yaml"
run_case "Default file backend" Edit "$file_repo" "$file_repo/TASKS.md" 0

no_git="$fixture/no-git"
mkdir -p "$no_git"
run_case "Outside a git repo" Write "$no_git" "$no_git/TASKS.md" 0

fields=(Hypothesis Measurement Success Pivot Anchor)
complete="$(printf -- '- **%s**: qualified value\n' "${fields[@]}")"
printf '%s\n' "$complete" > "$issues/task body.md"
printf '%s\n' 'no fields' > "$issues/blank.md"
run_case "Ordinary GitHub issue" Bash "$issues" 'gh issue create --label bug --body ""' 0
run_case "Ordinary label with a comma" Bash "$issues" "gh issue create --label '\"bug,tasks.md\"'" 0
run_case "Label in prose" Bash "$issues" 'gh issue create --body "example --label tasks.md"' 0
run_case "Example command" Bash "$issues" "echo 'gh issue create --label tasks.md'" 0
run_case "Issue edit" Bash "$issues" 'gh issue edit 42 --add-label tasks.md' 0
run_case "Complete inline task" Bash "$issues" "gh issue create --label tasks.md --body '$complete'" 0
run_case "Localized title still needs Anchor" Bash "$issues" "gh issue create --title 'Café' -l tasks.md --body '${complete%$'\n'*}'" 2 'Missing or blank GitHub task fields: Anchor'
headings="$(printf '## %s\n\nqualified value\n\n' "${fields[@]}")"
run_case "Complete task with headings" Bash "$issues" "gh issue create -l tasks.md --body '$headings'" 0
empty_heading=$'## Hypothesis\n\n'"${complete#*$'\n'}"
run_case "Empty heading before an inline field" Bash "$issues" "gh issue create -l tasks.md --body '$empty_heading'" 2 'Hypothesis'
run_case "Complete task file" Bash "$issues" 'gh issue create --label=tasks.md --body-file="task body.md"' 0
run_case "Complete absolute task file" Bash "$issues" "gh -R owner/repo issue create -ltasks.md -F '$issues/task body.md'" 0
run_case "Complete absolute file after cd" Bash "$issues" "cd nested && gh issue create -l tasks.md -F '$issues/task body.md'" 0
run_case "Relative file after cd" Bash "$issues" 'cd nested && gh issue create -l tasks.md -F "task body.md"' 2 'Pass --body-file with the absolute path of an existing file'
run_case "Body file in a variable" Bash "$issues" "BODY='$issues/task body.md'; gh issue create -l tasks.md --body-file \"\$BODY\"" 0
run_case "Body file under a directory variable" Bash "$issues" "D=$issues"$'\n''gh issue create -l tasks.md --body-file "${D}/task body.md"' 0
cp "$issues/task body.md" "$issues/"'$B'
run_case "One path case reads a different file than the command uses" Bash "$issues" "B=blank.md; gh issue create -l tasks.md -F '\$B'" 0
run_case "Variable set twice" Bash "$issues" "B=missing.md; B='$issues/task body.md'; gh issue create -l tasks.md -F \"\$B\"" 2 'Pass --body-file'
run_case "Variable from a command" Bash "$issues" 'B=$(mktemp); gh issue create -l tasks.md -F "$B"' 2 'Pass --body-file'
run_case "Variable with blank fields" Bash "$issues" "B='$issues/blank.md'; gh issue create -l tasks.md -F \"\$B\"" 2 'Hypothesis'
run_case "Prefix assignment does not fill the variable" Bash "$issues" "B='$issues/task body.md' gh issue create -l tasks.md -F \"\$B\"" 2 'Pass --body-file'
run_case "Later assignment does not fill the variable" Bash "$issues" "gh issue create -l tasks.md -F \"\$B\"; B='$issues/task body.md'" 2 'Pass --body-file'
run_case "Missing body" Bash "$issues" 'gh issue create --label bug -l tasks.md' 2 'Pass --body-file with the absolute path of an existing file'
run_case "Missing body with the new alias" Bash "$issues" 'gh issue new --label tasks.md' 2 'Pass --body-file with the absolute path of an existing file'
run_case "Expanded body needs an inspectable file" Bash "$issues" 'gh issue create -l tasks.md --body "$(cat body.md)"' 2 \
  'Pass --body-file with the absolute path of an existing file containing Hypothesis, Measurement, Success, Pivot and Anchor.'
run_case "Missing body file" Bash "$issues" 'gh issue create --label tasks.md -F missing.md' 2 'Pass --body-file with the absolute path of an existing file'
file_heredoc="cat > '$issues/new-body.md' <<'EOF'"$'\n'"$complete"$'\nEOF\n'"gh issue create -l tasks.md -F '$issues/new-body.md'"
run_case "Complete task from a file written by heredoc" Bash "$issues" "$file_heredoc" 0
inline_heredoc='gh issue create -l tasks.md --body "$(cat <<'"'EOF'"$'\n'"$complete"$'\nEOF\n'')"'
run_case "Complete inline task from a heredoc expansion" Bash "$issues" "$inline_heredoc" 0
stdin_heredoc="gh issue create -l tasks.md --body-file - <<'EOF'"$'\n'
run_case "Complete task from heredoc stdin" Bash "$issues" "$stdin_heredoc$complete"$'\nEOF' 0
run_case "Heredoc stdin missing Anchor" Bash "$issues" "$stdin_heredoc${complete%$'\n'*}"$'\nEOF' 2 'Anchor'
run_case "Second task is incomplete" Bash "$issues" "gh issue create --label tasks.md --body '$complete' && gh issue create --label tasks.md" 2 'Hypothesis'

for field in "${fields[@]}"; do
  missing="$(printf '%s\n' "$complete" | grep -vF "**$field**:")"
  run_case "Missing $field" Bash "$issues" "gh issue create -l bug,tasks.md -b '$missing'" 2 "$field"
  blank="$missing"$'\n'"- **$field**:  **  "
  printf '%s\n' "$blank" > "$issues/task body.md"
  run_case "Blank $field" Bash "$issues" 'gh issue create --label tasks.md --body-file "task body.md"' 2 "$field"
done

payload=$("$jq_bin" -nc --arg file "$issues/TASKS.md" --arg cwd "$issues" \
  '{hook_event_name:"PreToolUse",tool_name:"Write",cwd:$cwd,tool_input:{file_path:$file}}')
HOOK_BYPASS_TASKS_MD_BACKEND_GUARD=1 HOOK_DECISIONS_LOG="$fixture/decisions.jsonl" \
  /bin/bash "$script" <<<"$payload" >/dev/null 2>&1
printf '%s\n' "Bypass env var: exit 0"

# jq only in the Homebrew folder: hide the system jq in a copy of the hooks.
brew="$fixture/brew-jq"
system="$fixture/system"
mkdir -p "$brew" "$system" "$fixture/home"
for tool in /bin/* /usr/bin/*; do
  [[ "${tool##*/}" == jq ]] || ln -sfn "$tool" "$system/${tool##*/}"
done
cp -R "${script%/checks/*}/checks" "${script%/checks/*}/lib" "$fixture/"
sed -e "s|^export PATH=/usr/bin:/bin$|export PATH=$system|" \
  -e "s|/opt/homebrew/bin/jq|$brew/jq|g" -e "s|/usr/local/bin/jq|$fixture/none/jq|g" "$script" >"$fixture/checks/tasks-md-backend-guard.sh"
brew_case() {
  local label="$1" tool="$2" input="$3" expected="$4" message="${5:-}" payload output rc=0
  payload=$("$jq_bin" -nc --arg tool "$tool" --arg file "$input" --arg cwd "$issues" \
    '{hook_event_name:"PreToolUse",tool_name:$tool,cwd:$cwd,tool_input:
      (if $tool == "Bash" then {command:$file} else {file_path:$file} end)}')
  output=$(env -i HOME="$fixture/home" PATH="$system" HOOK_DECISIONS_LOG="$fixture/decisions.jsonl" \
    /bin/bash "$fixture/checks/tasks-md-backend-guard.sh" <<<"$payload" 2>&1) || rc=$?
  if [[ "$rc" != "$expected" || ( -n "$message" && "$output" != *"$message"* ) ]]; then
    printf '%s: expected exit %s %s, received %s: %s\n' "$label" "$expected" "$message" "$rc" "$output" >&2
    exit 1
  fi
  printf '%s: exit %s\n' "$label" "$rc"
}
brew_case "No jq anywhere still refuses" Bash ls 2 "require jq"
ln -s "$jq_bin" "$brew/jq"
brew_case "Homebrew jq runs ls" Bash ls 0
brew_case "Homebrew jq refuses a TASKS.md write" Write "$issues/TASKS.md" 2 "gh issue create"
brew_case "Homebrew jq refuses a TASKS.md edit" Edit TASKS.md 2 "github-issues"
brew_case "Homebrew jq refuses an incomplete task" Bash "gh issue create --label tasks.md" 2 "Hypothesis"
