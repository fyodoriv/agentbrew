#!/bin/bash
# Test fixture for checks/detached-start-needs-watch.sh. Run: bash detached-start-needs-watch.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/detached-start-needs-watch.sh"
FAIL=0
check() { # label expected-exit command background
  local input; input=$(jq -nc --arg c "$3" --argjson b "$4" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c,run_in_background:$b}}')
  local got; echo "$input" | bash "$SCRIPT" >/dev/null 2>&1; got=$?
  if [ "$got" != "$2" ]; then echo "FAIL $1: expected $2, got $got"; FAIL=1; fi
}
# A search or lookup can name a detach command without running it (#1995).
check "search for nohup" 0 "rg -n nohup scripts/" false
check "search for disown" 0 "grep -rn disown hooks/" false
check "command lookup" 0 "command -v setsid" false
check "path lookup" 0 "which setsid" false
check "history search" 0 "git log -S nohup" false
check "coproc argument" 0 "echo coproc" false
check "wrapped lookup" 0 "sudo env X=1 command -V nohup" false
check "path argument" 0 "ls /usr/bin/setsid" false
check "watch before actual detach" 2 "rg nohup; wait; setsid job" false
check "detach after search" 2 "rg nohup && nohup job" false
check "sudo and env prefixes" 2 "sudo -u root env X=1 /usr/bin/setsid job" false
check "command invocation" 2 "command nohup job" false
check "leading redirection" 2 ">log nohup job" false
check "shell options with a detach" 2 "sudo bash -o pipefail -c 'setsid job'" false
check "wrapped search" 0 "env X=1 rg nohup" false
check "plain disown" 2 "run; disown" false
check "conditional coproc" 2 "if true; then coproc job; fi" false
check "subshell" 2 "(nohup job)" false
check "quoted shell start without ampersand" 2 "bash -lc 'nohup job'" false
check "remote start without ampersand" 2 "ssh host 'setsid job'" false
check "watch after wrapped start" 0 "X=1 nohup job; pgrep job" false
check "nohup with no watch blocked" 2 "nohup sidequest gifts refill --for mom > log 2>&1 &" false
check "trailing & blocked" 2 "scripts/ship.sh --title x &" false
check "claude -p & blocked" 2 "claude -p 'refill' >out.txt 2>&1 & echo started" false
check "setsid blocked" 2 "setsid node worker.js" false
check "disown blocked" 2 "node worker.js & disown" false
check "tracked run_in_background ok" 0 "sidequest gifts refill --for mom" true
check "tracked bg nohup ok" 0 "nohup scripts/ship.sh" true
check "detach with kill -0 check ok" 0 "node w.js >l 2>&1 & pid=\$!; sleep 3; kill -0 \$pid && tail -5 l" false
check "watch after &&" 0 'node w.js >l 2>&1 & pid=$!; sleep 3 && kill -0 $pid && tail -5 l' false
check "watch in if" 0 'node w.js >l 2>&1 & pid=$!; sleep 3; if kill -0 $pid; then tail -5 l; fi' false
check "watch in while" 0 'w & while kill -0 $!; do sleep 1; done' false
check "negated watch in until" 0 'w & until ! pgrep w; do sleep 1; done' false
check "watch after then" 0 'w & if test -n "$!"; then wait; fi' false
check "watch after do" 0 'w & for pid in $!; do wait "$pid"; done' false
check "no watch after &&" 2 'w & sleep 3 && tail -5 l' false
check "watch words as arguments" 2 'w & sleep 3 && echo if wait' false
check "quoted && watch is text" 2 'w & echo "sleep 3 && wait"' false
check "quoted shell command with a watch" 0 "bash -c 'w & sleep 3 && wait'" false
check "commented watch after &&" 2 'w & sleep 3 # && wait' false
check "detach with wait ok" 0 "a & b & wait" false
check "&& is not a detach" 0 "pnpm install && pnpm build" false
check "stderr pipe stays foreground" 0 "npm run build |& tail -20" false
check "stderr pipe in quoted shell code" 0 "bash -c 'npm run build |& tail -20'" false
check "background pipeline blocked" 2 "npm run build |& tail -20 &" false
check "stderr pipe after a literal backslash" 0 'echo \\|& tail' false
check "escaped pipe before a detach blocked" 2 'echo \|&' false
check "2>&1 is not a detach" 0 "make test 2>&1 | tail" false
check "&> is not a detach" 0 "make &> log.txt" false
check "foreground ok" 0 "scripts/ship.sh --title x" false
check "heredoc text is not a detach" 0 "cat > body.md <<'EOF'
\$ nohup sleep 1 > /dev/null 2>&1 &
EOF
gh pr edit 1 --body-file body.md" false
check "quoted text is not a detach" 0 "echo 'run nohup cmd &' && git commit -m \"use & and nohup\"" false
check "detach after a heredoc blocked" 2 "cat > a <<EOF
x
EOF
nohup node w.js &" false
check "detach on a heredoc line blocked" 2 "cat <<'EOF' ; nohup sleep 1 &
x
EOF" false
check "heredoc piped to setsid blocked" 2 "cat <<EOF | setsid foo
x
EOF" false
check "apostrophes in words keep a detach" 2 "echo don't; nohup sleep 100 & echo can't" false
check "apostrophes in comments keep a detach" 2 "git log # it's
sleep 9 & # isn't" false
check "bash -c detach blocked" 2 "bash -c 'nohup sleep 100 &'" false
check "eval detach blocked" 2 "eval \"sleep 100 &\"" false
check "ssh detach blocked" 2 "ssh host 'nohup x &'" false
check "command substitution in quotes blocked" 2 "echo \"started \$(setsid foo &)\"" false
check "backticks in quotes blocked" 2 "x=\"\`nohup a &\`\"" false
check "bash -lc detach blocked" 2 "bash -lc 'sleep 1 &'" false
check "bash --norc -c detach blocked" 2 "bash --norc -c 'sleep 1 &'" false
check "dash -c detach blocked" 2 "dash -c 'sleep 1 &'" false
check "source process substitution blocked" 2 "source <(echo 'sleep 1 &')" false
check "python -c detach blocked" 2 "python3 -c 'import os; os.system(\"sleep 1 &\")'" false
check "ssh and eval words in a message ok" 0 "git commit -m 'fix ssh & eval handling'" false
check "absolute shell path blocked" 2 "/bin/bash -c 'sleep 1 &'" false
check "env prefix blocked" 2 "/usr/bin/env FOO=1 bash -c 'sleep 1 &'" false
check "sudo options blocked" 2 "sudo -u root bash -o pipefail -c 'sleep 1 &'" false
check "then prefix blocked" 2 "if true; then bash -c 'sleep 1 &'; fi" false
check "xargs sh blocked" 2 "echo x | xargs sh -c 'sleep 1 &'" false
check "pipe into bash blocked" 2 "echo 'sleep 1 &' | bash" false
check "heredoc into sh blocked" 2 "sh <<'EOF'
nohup x &
EOF" false
check "awk system blocked" 2 "awk 'BEGIN{system(\"sleep 1 &\")}'" false
check "tmux blocked" 2 "tmux new-session -d 'sleep 100 &'" false
check "quoted nohup blocked" 2 "'nohup' sleep 100" false
check "split-quoted nohup blocked" 2 "n'o'hup sleep 100" false
check "quoted shell name blocked" 2 "\"bash\" -c 'sleep 1 &'" false
check "shell in a variable blocked" 2 "\$SHELL -c 'sleep 1 &'" false
check "here-string is not a heredoc" 2 "cat <<<EOF
nohup a &
EOF" false
check "unknown runner blocked" 2 "pwsh -c 'sleep 1 &'" false
check "git -c alias blocked" 2 "git -c alias.x='!sleep 1 &' x" false
check "sed e blocked" 2 "sed '1e sleep 1 &' f" false
check "gh pr body heredoc ok" 0 "cat > b.md <<'EOF'
nohup x &
EOF
gh pr edit 1 --body-file b.md && echo done" false
check "git -c joined blocked" 2 "git -calias.x='!sleep 1 &' x" false
check "git rebase -x blocked" 2 "git rebase -x 'sleep 1 &' HEAD~1" false
check "git config alias blocked" 2 "git config alias.x '!sleep 1 &' && git x" false
check "env var command blocked" 2 "GIT_SSH_COMMAND='sleep 1 &' git ls-remote origin" false
check "editor var blocked" 2 "EDITOR='sleep 1 &' git commit" false
check "rg --pre blocked" 2 "rg --pre 'sleep 1 &' foo ." false
check "gh extension blocked" 2 "gh extension exec foo 'sleep 1 &'" false
check "path-named cat blocked" 2 "/tmp/x/cat 'nohup x &'" false
check "git commit message ok" 0 "git commit -m 'run nohup x & check'" false
check "git fetch upload-pack blocked" 2 "git fetch --upload-pack='sleep 1 &' /tmp/r" false
check "git push receive-pack blocked" 2 "git push --receive-pack='sleep 1 &' /tmp/r" false
check "git pull exec blocked" 2 "git pull -r -x 'sleep 1 &'" false
check "gh passes git options blocked" 2 "gh repo clone o/r -- --upload-pack='sleep 1 &'" false
check "quoted kill -0 is no watch" 2 "echo 'kill -0 1' ; nohup y &" false
check "quoted pgrep is no watch" 2 "git commit -m 'pgrep'; nohup y &" false
check "git push message ok" 0 "git commit -m 'stop nohup & co' && git push -u origin HEAD" false
check "git option prefix blocked" 2 "git fetch --upload='sleep 1 &' /tmp/r" false
check "git exec prefix blocked" 2 "git pull --rebase --ex 'sleep 1 &'" false
check "wait as an argument is no watch" 2 "echo wait; nohup y &" false
check "pgrep in a comment is no watch" 2 "nohup y & # pgrep" false
check "kill -0 as an argument is no watch" 2 "echo kill -0 ; setsid y" false
check "real wait after a detach ok" 0 "a & b & wait" false
check "kill -0 after a detach ok" 0 "w & p=\$!; sleep 2; kill -0 \$p" false
check "backslash nohup blocked" 2 "no\\hup sleep 100" false
check "coproc blocked" 2 "coproc sleep 100" false
check "wait before the detach is no watch" 2 "wait; nohup y &" false
check "pgrep before the detach is no watch" 2 "pgrep foo; nohup y &" false
# A quoted ampersand in a read-only search, or in a heredoc fed to an
# interpreter's stdin script, is text, not a detach.
check "grep with a quoted ampersand ok" 0 "grep -c '&gt;' file.txt" false
check "rg with a quoted ampersand ok" 0 "rg -n 'a & b' src" false
check "python stdin heredoc with an ampersand ok" 0 "python3 - <<'EOF'
x = 1 & 2
EOF" false
check "python implicit stdin" 0 "python3 <<'EOF'
print(5 & 3)
EOF" false
check "node implicit stdin before another script" 0 "node <<'EOF'
console.log(5 & 3)
EOF
bash t.sh" false
check "implicit stdin with an unquoted literal body" 0 "python3 <<EOF
print(5 & 3)
EOF" false
check "unquoted stdin still expands shell commands" 2 "python3 <<EOF
\$(sleep 9 &)
EOF" false
check "implicit stdin with a trailing detach" 2 "node <<'EOF' &
console.log(5 & 3)
EOF" false
check "script path keeps the heredoc visible" 2 "python3 run.py <<'EOF'
sleep 9 &
EOF" false
check "script path after the redirection still counts" 2 "python3 <<'EOF' run.py
sleep 9 &
EOF" false
check "shell argument is not an interpreter command" 2 "sh -s python3 <<'EOF'
sleep 9 &
EOF" false
check "python -c with an ampersand still blocked" 2 "python3 -c 'import os' &" false
check "grep then a bare detach still blocked" 2 "grep -c 'x' f; nohup y &" false
check "python heredoc then a detach still blocked" 2 "python3 - <<'EOF'
x = 1
EOF
nohup y &" false
# A quoted-tag heredoc fed to an interpreter's stdin stays text when another
# command in the call is not data-only (#1763). A heredoc fed to a shell,
# an unquoted tag, and an interpreter name used as an argument stay code.
check "python stdin heredoc then a script run ok" 0 "python3 - <<'EOF'
import re
print(re.sub(r'a&b', 'x', 'a&b'))
EOF
git diff --stat; bash t.sh" false
check "bash stdin heredoc that backgrounds a sleep, then a script, blocked" 2 "bash - <<'EOF'
sleep 9 &
EOF
bash t.sh" false
check "python heredoc, a script, then a detach still blocked" 2 "python3 - <<'EOF'
x = 1 & 2
EOF
bash t.sh; nohup y &" false
check "python heredoc with an unquoted literal body next to a script ok" 0 "python3 - <<EOF
x = 1 & 2
EOF
bash t.sh" false
check "interpreter name as a shell argument blocked" 2 "sh -s python3 - <<'EOF'
sleep 9 &
EOF
bash t.sh" false
check "detach on the python heredoc line blocked" 2 "python3 - <<'EOF' &
x = 1
EOF
bash t.sh" false
# Quoted ampersands in sed, jq, a piped curl, and after a bare assignment are text.
check "sed with a quoted ampersand ok" 0 "sed -n 's/a&b/x/p' f" false
check "jq with a quoted ampersand ok" 0 "jq -r \".a & .b\" f.json" false
check "curl piped to jq with a quoted ampersand ok" 0 "curl -s \"https://e.example.com/?a=1&b=2\" | jq ." false
check "bare assignment then a quoted ampersand ok" 0 "X=1; echo \"a & b\"" false
check "sed e flag with an ampersand still blocked" 2 "sed 's/x/sleep 9 \&/e' f" false
check "assignment prefix to a command still blocked" 2 "EDITOR='x &' git commit" false
check "bash -c with a quoted detach still blocked" 2 "bash -c \"sleep 9 &\"" false
check "bare sleep detach still blocked" 2 "sleep 100 &" false
# Quoted data in unfamiliar commands and substitutions (#1994).
check "browser query string" 0 'agent-browser open "https://example.com/search?q=a&page=2"' false
check "query string inside substitution" 0 'x=$(curl -s "https://e.example.com/?a=1&b=2")' false
check "attached awk separator" 0 "awk -F'&' '{print \$1}' f" false
check "script argument" 0 'npx tsx s.ts "a & b"' false
check "redirect and quoted pipeline argument" 0 'cmd 2>&1 | grep "a & b"' false
check "unknown program with attached option" 0 "my-tool --query='a&b'" false
check "real detach after a quoted query" 2 'my-tool "a&b" &' false
check "detach inside substitution" 2 'x=$(my-tool "a&b" &)' false
check "shell inside substitution" 2 "x=\$(bash -c 'sleep 1 &')" false
check "node executes a command" 2 "node -e 'require(\"child_process\").exec(\"sleep 1 &\")'" false
check "npx command string" 2 "npx -c 'sleep 1 &'" false
check "wrapped shell command" 2 "docker exec box sh -c 'sleep 1 &'" false
check "literal substitution text" 0 "my-tool '\$(a & b)'" false
check "shell in a pipeline" 2 "my-tool 'a&b' | sh -c 'sleep 1 &'" false
# GitHub CLI query parameters and Markdown in issue bodies (#2031).
check "quoted API query" 0 'gh api "search/issues?q=bug&per_page=1"' false
check "quoted API query with raw field" 0 'gh api "search/issues?q=bug&per_page=1" --raw-field sort=created' false
check "issue body with a code span" 0 "gh issue create --body 'Run \`sleep 9 &\` here'" false
check "issue body with a repo option" 0 'gh issue create --repo owner/repo --body "Run sleep 9 & here"' false
check "detach after a quoted API query" 2 'gh api "search/issues?q=bug&per_page=1" &' false
check "backticks run inside double quotes" 2 'gh issue create --body "Run `sleep 9 &` here"' false
check "unquoted backticks still run" 2 'echo `sleep 9 &`' false
# A cat heredoc that writes a text file (a PR body) is text, even with code
# spans in it or a script run next to it (#1831). A body that can run code,
# a file a later command runs, and a heredoc piped on stay code.
check "unquoted heredoc to a file with a prose ampersand ok" 0 "cat > body.md <<EOF
Thanks to Ann & Bob.
EOF" false
check "quoted heredoc body with code spans and an ampersand ok" 0 "cat > body.md <<'EOF'
Ann & Bob fixed \`npm test\` and \$(x).
EOF
gh pr create --body-file body.md" false
check "PR body heredoc then a script run ok" 0 "cat > \"\$TMPDIR/body.md\" <<EOF
Ann & Bob
EOF
heavy-run npm test" false
check "PR body heredoc then a command substitution ok" 0 "cat <<'EOF' > b.md
Ann & Bob, see \`x\`.
EOF
gh pr create --body-file b.md --head \"\$(git branch --show-current)\"" false
check "unquoted heredoc with a backtick detach blocked" 2 "cat > body.md <<EOF
\`sleep 9 &\`
EOF" false
check "heredoc to a script that runs blocked" 2 "cat > t.sh <<'EOF'
sleep 9 &
EOF
bash t.sh" false
check "heredoc to a text file that runs blocked" 2 "cat > n.md <<'EOF'
sleep 9 &
EOF
heavy-run true; bash n.md" false
check "cat heredoc piped to a shell blocked" 2 "cat <<'EOF' | bash
sleep 9 &
EOF
heavy-run true" false
check "cat heredoc into a process substitution blocked" 2 "cat > >(sh) <<'EOF'
sleep 9 &
EOF
heavy-run true" false
check "text file piped to a shell later blocked" 2 "cat > n.md <<'EOF'
sleep 9 &
EOF
heavy-run true; cat n.md | sh" false
check "PR body heredoc then a real detach blocked" 2 "cat > body.md <<'EOF'
Ann & Bob
EOF
nohup y &" false
# Text the shell never runs, shaped like real blocked calls.
check "perl edit with a Rust reference ok" 0 "perl -0pi -e 's/fn load\(\n    store: &Store,/fn load(s: &S,/' src/lib.rs" false
check "python -I stdin script with an ampersand ok" 0 "python3 -I - <<'EOF'
s=s.replace('pub const A: &str','pub const B: &str')
EOF
heavy-run cargo clippy" false
check "API query in a loop ok" 0 'for r in a b; do gh api "repos/o/$r/runs?status=queued&per_page=1" --jq .n; done; q=$((q+$(gh api "r?x=1&y=2" --jq .n)))' false
check "sed replacement with the matched text ok" 0 'sed -i "s/^map <C-x> <Nop>$/&/" home/vimrc' false
check "written source file then formatter ok" 0 "cat > x.rs <<'EOF'
let a = &b;
EOF
rustfmt --edition 2021 x.rs" false
check "syntax check of a written script ok" 0 "cat > x.sh <<'EOF'
echo 'a & b'
EOF
bash -n x.sh" false
check "program path in a variable ok" 0 "PY=/usr/bin/python3; \$PY - <<'EOF'
print(5 & 3)
EOF" false
check "sourced env file next to an ampersand ok" 0 '. "$S/env.sh"; echo "a & b"' false
check "shell name as a search word ok" 0 "which bash; grep -n sh f; echo 'a & b'" false
check "editor command ok" 0 "vim -es -c 'echo &ft' -c 'qa!'" false
check "AppleScript concatenation ok" 0 "osascript -e 'set body of r to (body of r) & \"x\"'" false
# Issues #1428, #1439, #1842, #1438, #1432.
check "PR body heredoc inside a substitution ok (#1428)" 0 "gh pr create --title t --body \"\$(cat <<'EOF'
Ann & Bob
EOF
)\"" false
check "real detach after a substitution heredoc (#1428)" 2 "gh pr create --body \"\$(cat <<'EOF'
Ann & Bob
EOF
)\"; nohup y &" false
check "node -e with a quoted ampersand ok (#1439)" 0 "node -e \"console.log('a & b')\"" false
check "python -c with a quoted ampersand ok (#1439)" 0 "python3 -c 'print(5 & 3)'" false
check "gh --repo with a body heredoc ok (#1842)" 0 "cat > body.md <<'EOF'
Ann & Bob
EOF
gh pr create --repo o/r --body-file body.md" false
check "repo selector before pr create with prose (#1842)" 0 "cat > body.md <<'EOF'
Build & test
EOF
gh --repo o/r pr create --reviewer team --title 'Build & test' --body-file body.md" false
check "short repo selector before pr create (#1842)" 0 "gh -R o/r pr create --title 'Build & test' --body-file body.md" false
check "attached repo selector before pr create (#1842)" 0 "gh --repo=o/r pr create --title 'Build & test' --body-file body.md" false
check "repo selector with a real detach (#1842)" 2 "gh --repo=o/r pr create --title 'Build & test' --body-file body.md &" false
check "repo selector before clone with git options (#1842)" 2 "gh -R o/r repo clone o/r -- --upload-pack='sleep 1 &'" false
check "quoted ampersand next to a substitution ok (#1432)" 0 'echo "$(pwd) a & b" | sed "s/a & b/x/"' false
# Git commands that only move, remove, name or download take a quoted `&` as text (#3076).
check "git mv of a name with an ampersand ok" 0 'git mv "docs/Q&A.md" docs/qa.md' false
check "git rm of a name with an ampersand ok" 0 'git rm "docs/Q&A.md"' false
check "git config user.name with an ampersand ok" 0 'git config user.name "Smith & Sons"' false
check "git config --global user.email with an ampersand ok" 0 'git config --global user.email "a&b@example.com"' false
check "git clone of a URL with a query ok" 0 'git clone "https://example.com/r.git?a=1&b=2"' false
check "git clone with a depth and a query URL ok" 0 'git clone --depth 1 "https://example.com/r.git?a=1&b=2" dir' false
check "git mv with a real detach" 2 'git mv "a&b" c &' false
check "git mv inside sh -c with a real detach" 2 "sh -c 'git mv a b; sleep 1 &'" false
check "git config program key with a detach" 2 "git config core.editor 'sleep 1 &'" false
check "git config ssh command with a detach" 2 "git config --global core.sshCommand 'sleep 1 &'" false
check "git config unknown form stays blocked" 2 "git config --file f user.name 'a & b'" false
check "git clone upload-pack stays blocked" 2 "git clone --upload-pack='sleep 1 &' /tmp/r" false
check "git clone short upload-pack stays blocked" 2 "git clone -u 'sleep 1 &' /tmp/r" false
check "git clone config stays blocked" 2 "git clone -c core.sshCommand='sleep 1 &' u" false
check "git clone upload-pack shaped like a URL stays blocked" 2 "git clone -u 'https://x&id' /tmp/r" false
check "git clone ext transport stays blocked" 2 "git clone 'ext::sh -c sleep% 1% &'" false
check "git clone URL with a shell tail stays blocked" 2 "git clone -u 'https://x;sleep 1 &' /tmp/r" false
msg="$(jq -nc '{tool_name:"Bash",tool_input:{command:"tmux send-keys \u0027a & b\u0027"}}' | bash "$SCRIPT" 2>&1 >/dev/null)" || true
case "$msg" in *"Write tool"*run_in_background*) ;; *) echo "FAIL a doubtful quoted ampersand names the fix (#1438)"; FAIL=1 ;; esac
# A heredoc fed to a shell stays code next to another heredoc (#1863).
check "shell heredoc before a python heredoc blocked (#1863)" 2 "bash <<'SH'; python3 - <<'EOF'
sleep 99 &
SH
print(1)
EOF" false
# Ways to hide a real start.
for hidden in \
  "bash -c -- 'sleep 9 &'" "bash -c -e 'sleep 9 &'" "bash <<<'sleep 9 &'" "eval sleep 9 \\&" \
  "X='sleep 9 &'; eval \"\$X\"" "X='sleep 9 &'; bash -c \"\$X\"" "A=nohup; \$A sleep 9" \
  "echo 'sleep 9 &' | (bash)" "echo 'sleep 9 &' | xargs -I{} sh -c '{}'" "echo 'run &' | ssh h" \
  "echo 'sleep 9 &' | at now" "env -S 'nohup sleep 9'" "function f { nohup x; }; f" \
  "printf 'sleep 9 &\\n' > a.sh; bash a.sh" "echo 'nohup x' > a.sh && sh a.sh" \
  "echo \"\$(case a in a) nohup x;; b) true;; esac)\"" "trap 'sleep 9 &' EXIT" "git grep -O'sh -c \"x &\"' a" \
  "echo a >x#y; sleep 9 &" "echo \${x:-#}; sleep 9 &" "echo \$((1<<2)); sleep 9 &" "[[ \$x =~ ^a(b|c)\$ ]]; sleep 9 &"; do
  check "hidden start: $hidden" 2 "$hidden" false
done
for hidden in \
  "bash -c \"\$(cat <<'EOF'
sleep 9 &
EOF
)\"" "read -r -d '' s <<'EOF'
sleep 9 &
EOF
eval \"\$s\"" "cat <<-EOF > a.sh
	sleep 9 &
	EOF
bash a.sh" "cat > a <<'EOF'
sleep 9 &
EOF
mv a b; bash b" "cat > a.sh <<'EOF'
sleep 9 &
EOF
for f in *.sh; do bash \"\$f\"; done" "echo \$(cat <<EOF
)
EOF
); sleep 9 &"; do
  check "hidden start in a heredoc: ${hidden%%
*}" 2 "$hidden" false
done
# Holes an independent review found in the first version of the parser.
for hidden in \
  "echo 'sleep 1 &' |
bash" \
  "cat <<'EOF' | { cd /tmp && bash; }
sleep 1 &
EOF" \
  "{ cd /tmp && bash -s; } <<'EOF'
sleep 1 &
EOF" \
  "(cd /tmp && bash) <<EOF
sleep 1 &
EOF" \
  "{ echo 'sleep 1 &'; } > r.sh; bash r.sh" \
  "(echo 'sleep 1 &') > r.sh; bash r.sh" \
  "cat <<'EOF' | tee r.sh >/dev/null
sleep 1 &
EOF
bash r.sh" \
  "dd of=r.sh <<EOF
sleep 1 &
EOF
bash r.sh" \
  'sleep 1 & echo "$(wait)"' '(sleep 1 &); wait' 'x=$(sleep 1 >/dev/null 2>&1 & echo $!); wait'; do
  check "review hole: ${hidden%%
*}" 2 "$hidden" false
done
check "shift inside arithmetic ok" 0 'echo $((n - 1 << 2)); let x=1<<2' false
check "regex with angle brackets after if ok" 0 'if [[ $x =~ (<<|>>) ]]; then echo; fi' false
check "arithmetic bit test ok" 0 'echo $(( total - used & 0xff ))' false
check "interpreter behind a runner ok" 0 'uv run python -c "print(1 & 2)"' false
check "git messages next to -c and stash ok" 0 'git -c user.name=x commit -m "R & D" && git stash push -m "R & D"' false
check "tool output eval next to a query string ok" 0 'eval "$(brew shellenv)" && curl "https://x.test/?a=1&b=2"' false
check "find with a data program ok" 0 "find . -name '*.md' -exec grep -l 'R&D' {} +" false
# Holes the second review pass found.
for hidden in \
  "cat > job.sh <<'EOF'
sleep 1 &
EOF
bash -c \"\$(cat job.sh)\"" \
  "cat > job.sh <<'EOF'
sleep 1 &
EOF
eval \"\$(<job.sh)\"" \
  "C='sleep 1 &'; eval \"\$(echo \"\$C\")\"" \
  "docker run --rm node sh -c 'sleep 1 &'" "bash -c 'sleep 1 &' node" \
  "bash -c 'sleep 1 & command -v /usr/bin/python3'" "tmux new -d -s node 'sleep 1 &'" \
  "((sleep 1 &) && (true))" "sleep 1 & (case x in x) wait;; esac)"; do
  check "second review hole: ${hidden%%
*}" 2 "$hidden" false
done
check "shell name as an argument ok" 0 'apt-get install -y zsh && pkill -f zsh; echo "R&D"' false
check "ssh and a script behind a variable after a pipe ok" 0 'ls | head; ssh host uptime; $PY s.py; echo "R&D"' false
# A shell opened by su, sudo -s or sudo -i reads its input as code.
for opener in "sudo -s" "sudo -i" "sudo su -" "su - bob" "sudo -u bob -s" "sudo -iu bob" "doas -s" \
  "ssh host sudo -s" "ssh host 'sudo -s'"; do
  check "heredoc into $opener" 2 "$opener <<'EOF'
sleep 1 &
EOF" false
  check "pipe into $opener" 2 "echo 'sleep 1 &' | $opener" false
done
check "here-string into sudo -s" 2 "sudo -s <<<'sleep 1 &'" false
check "written file into sudo -s" 2 "cat > a.txt <<'EOF'
sleep 1 &
EOF
sudo -s < a.txt" false
check "sudo --user takes a word" 2 "sudo --user bob nohup job" false
check "bundled sudo -nu takes a word" 2 "sudo -nu bob nohup job" false
check "sudo with a user and a data program ok" 0 'sudo -u bob cat notes; echo "R&D"' false
check "su -c with plain text ok" 0 "su bob -c 'echo hi'; echo 'R&D'" false
# A note next to a script behind a variable, a glob or a piped shell is not run.
body="cat > body.md <<'EOF'
Ann & Bob
EOF"
for runner in 'bash "$SCRIPT"' 'for f in t/*.sh; do bash "$f"; done' 'curl -s https://x.test/i | sh'; do
  check "note beside $runner ok" 0 "$body
$runner" false
done
check "note with an apostrophe beside bash \$SCRIPT ok" 0 "cat > body.md <<'EOF'
Ann's & Bob
EOF
bash \"\$SCRIPT\"" false
note="cat > body.md <<'EOF'
sleep 1 &
EOF"
for runner in 'S=body.md; bash "$S"' 'for f in body.md; do bash "$f"; done' 'for f in *.md; do sh "$f"; done' \
  'bash *.md' 'cat body.md | sh' 'cat ./*.md | sh' 'curl -s https://x.test/i | sh; cat body.md | bash'; do
  check "note that runs: $runner" 2 "$note
$runner" false
done
# Text for an interpreter or a new file is no start.
check "python heredoc with Rust text ok" 0 "python3 - <<'PY'
p = 'src/lib.rs'
s = open(p).read().replace('fn f(value: u8)', 'fn f(&value: &u8) -> &str')
open(p, 'w').write(s)
PY" false
check "python heredoc with Rust text and an argument ok" 0 "python3 <<'PY'
s = 'let x = &value; a && b'
PY" false
check "heredoc that writes a python file naming nohup ok" 0 "cat > tool.py <<'EOF'
# Never use nohup here.
CMD = 'nohup job &'
EOF" false
check "that file, then python runs it ok" 0 "cat > tool.py <<'EOF'
CMD = 'nohup job &'
EOF
python3 tool.py" false
# A shell file that a variable may name is still read as code, so its own `wait` counts.
check "shell file behind a variable with its own wait ok" 0 "cat > job.sh <<'EOF'
sleep 1 & wait
EOF
bash \"\$SCRIPT\"" false
# A command the parser cannot read is blocked.
check "unclosed quote with an ampersand blocked" 2 "echo 'a & b" false
# Every form that the block message shows passes, so one block is enough (#2713).
for misplaced in 'wait; worker &' 'worker & bash -c "wait"'; do
  check "misplaced watch blocks" 2 "$misplaced" false
  check "misplaced watch still blocks on retry" 2 "$misplaced" false
  msg="$(jq -nc --arg c "$misplaced" '{tool_name:"Bash",tool_input:{command:$c}}' | bash "$SCRIPT" 2>&1 >/dev/null)" || true
  case "$msg" in
    *'after the launch in the same shell'*'wait "$!"'*) ;;
    *) echo "FAIL misplaced watch needs a same-shell retry"; FAIL=1 ;;
  esac
done
check "waiting for this child in the launching shell works" 0 'worker & wait "$!"' false
msg="$(jq -nc '{tool_name:"Bash",tool_input:{command:"nohup job &"}}' | bash "$SCRIPT" 2>&1 >/dev/null)" || true
forms=0
while IFS= read -r form; do
  forms=$((forms + 1))
  check "form in the block message: $form" 0 "$form" false
done < <(printf '%s\n' "$msg" | awk -F'`' '{for (i = 2; i <= NF; i += 2) if ($i ~ / /) print $i}')
[ "$forms" = 2 ] || { echo "FAIL the block message shows $forms command forms, expected 2"; FAIL=1; }
background="$(printf '%s\n' "$msg" | awk '/^Example Bash input: / {sub(/^Example Bash input: /, ""); print; exit}')"
if [ -n "$background" ]; then
  check "the background form in the block message" 0 "$(jq -r .command <<<"$background")" "$(jq -c .run_in_background <<<"$background")"
  [ "$(jq -r .run_in_background <<<"$background")" = true ] || FAIL=1
else
  echo "FAIL the block message omits the Bash input example"
  FAIL=1
fi
[ "$FAIL" = 0 ] && echo "detached-start-needs-watch: all passed"
exit $FAIL
