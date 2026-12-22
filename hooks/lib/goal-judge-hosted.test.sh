#!/bin/bash
# Offline fixture. No login, service, or checkout content is used.
set -euo pipefail
lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
export HOME="$root" PATH="$root/bin:$PATH"
unset BASH_ENV ENV DOTFILES_DIR AGENTBREW_TELEMETRY_SINK_FILE
mkdir -p "$root/bin" "$root/.config/agentbrew" "$root/.config/oss-readiness" "$root/.codex"
echo '{}' >"$root/.config/agentbrew/state.yaml"
echo 'export OSS_READINESS_INTERNAL_PATTERN=excluded-fixture' >"$root/.config/oss-readiness/oss-readiness.env"
# No child of the judge may inherit the private pattern.
printf '#!/bin/bash\n[ -z "${OSS_READINESS_INTERNAL_PATTERN:-}" ] || exit 1\ngrep -Fxq "{}" "$3"\n' >"$root/bin/yq"
printf '#!/bin/bash\ncat >/dev/null\n' >"$root/bin/gitleaks"
cat >"$root/bin/codex" <<'EOF'
#!/bin/bash
set -eu
root="${0%/bin/codex}"
cat >"$root/sent"
[ "$PWD" -ef "$CODEX_HOME" ] && [ "$PWD" -ef "$HOME" ] && [ -L auth.json ] || exit 1
[ -z "${OPENAI_BASE_URL:-}${OPENAI_API_KEY:-}${OSS_READINESS_INTERNAL_PATTERN:-}" ] || exit 1
case "$*" in
  *'--ephemeral --ignore-user-config'*'model_provider="openai"'*'forced_login_method="chatgpt"'*'--disable shell_tool'*) ;;
  *) exit 1 ;;
esac
printf 'Correct and safe.\nScore: 9/10\n'
EOF
chmod +x "$root/bin/"*
cat >"$root/public.diff" <<'EOF'
diff --git a/file b/file
--- a/file
+++ b/file
@@ -1 +1 @@
-before
+after
EOF
cat >"$root/input" <<EOF
GOAL-JUDGE-PROMPT v2
Judge-Id: ja
Judge-File: $root/local.md
Rubric-SHA: local
Contract-SHA: local
State: local-state

Your judge definition (verbatim from $root/local.md, up to its ## Calibration section):

Field: example
Score correctness.

Your role this round: Spec auditor.

Rules:
- Local only

Judged paths:
- $root/public.diff

Owner request (verbatim from the /goal command):
excluded-fixture
Goal contract (written by the runner):
private
EOF
runner() { bash "$lib/goal-judge-hosted.sh" "$@" <"$root/input"; }
deny() {
  if runner "${@:2}" >/dev/null 2>&1 || [ -e "$root/sent" ]; then
    echo "FAIL: $1" >&2; exit 1
  fi
}
login() {
  local claim
  claim="$(printf '{"https://api.openai.com/auth":{"chatgpt_plan_type":"%s"}}' "$1" | base64 | tr -d '\n')"
  printf '{"auth_mode":"chatgpt","tokens":{"id_token":"fixture.%s.example"}}' "$claim" >"$root/.codex/auth.json"
}
export RUN_GOAL_JUDGE_VENDORS=2 RUN_GOAL_JUDGE_PERSONAL=1
export OPENAI_BASE_URL=https://invalid.example.com OPENAI_API_KEY=fixture
runner --preview >"$root/approved"
grep -q '^+after' "$root/approved"
grep -q 'Score correctness' "$root/approved"
if grep -Eq 'excluded-fixture|private|local|Judge-File' "$root/approved"; then exit 1; fi
login plus
deny "no public approval"
cp "$root/approved" "$root/.config/agentbrew/goal-judge-approved.txt"
RUN_GOAL_JUDGE_PERSONAL=0 deny "no personal opt-in"
RUN_GOAL_JUDGE_VENDORS=1 deny "no vendor opt-in"
touch "$root/.config/agentbrew/telemetry-sink.json"
deny "corporate machine"
rm "$root/.config/agentbrew/telemetry-sink.json"
login enterprise
deny "organization account"
login plus
cp "$root/public.diff" "$root/original"
echo '+extra' >>"$root/public.diff"
deny "patch changed after approval"
echo '+excluded-fixture' >>"$root/public.diff"
deny "excluded text" --preview
cp "$root/original" "$root/public.diff"
echo '+password=fixture' >>"$root/public.diff"
deny "sensitive input" --preview
cp "$root/original" "$root/public.diff"
mv "$root/bin/gitleaks" "$root/scanner"
printf '#!/bin/bash\nexit 1\n' >"$root/bin/gitleaks"
chmod +x "$root/bin/gitleaks"
deny "failed scan"
mv "$root/scanner" "$root/bin/gitleaks"
runner >"$root/result"
cmp "$root/approved" "$root/sent"
grep -Fxq 'Score: 9/10' "$root/result"
grep -Fxq 'State: local-state' "$root/result"
grep -Fxq "Cache: $root/local.md" "$root/result"
echo "Hosted judge: disclosure controls and local verdict passed"
