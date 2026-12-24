#!/bin/bash
# Label issues that the work machine files in the owner's own repos (issue 2682).
# The home machine picks up that label (watch-issues, the work-machine pickup).
#
# Usage: work-machine-label.sh corporate          exit 0 on a corporate machine
#        work-machine-label.sh label <issue-url>  add the label to that issue
#
# "Corporate" is the dotfiles role check: is_enterprise: true in the chezmoi data
# (dotfiles docs/observability.md). `label` adds nothing on another machine or in a
# repo that the signed-in GitHub account does not own. It always exits 0, so a
# label never turns a filed issue into a failure.
set -uo pipefail

LABEL=from-work-machine

corporate() {
  local file="${XDG_CONFIG_HOME:-$HOME/.config}/chezmoi/chezmoi.yaml"
  [ -f "$file" ] &&
    grep -Eq "^[[:space:]]+is_enterprise:[[:space:]]*[\"']?true[\"']?[[:space:]]*(#.*)?$" "$file" 2>/dev/null
}

add_label() { gh issue edit "$1" --add-label "$LABEL" >/dev/null 2>&1; }

case "${1:-}" in
  corporate) corporate ;;
  label)
    url="${2:-}"
    [[ "$url" =~ ^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/issues/[0-9]+$ ]] || exit 0
    owner="${BASH_REMATCH[1]}"
    repo="$owner/${BASH_REMATCH[2]}"
    corporate || exit 0
    me="$(gh api user --jq .login 2>/dev/null || true)"
    if [ -z "$me" ]; then
      echo "$LABEL label not added (GitHub login unknown); the issue is filed: $url"
      exit 0
    fi
    [ "$(printf '%s' "$me" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')" ] || exit 0
    add_label "$url" && exit 0
    gh label create "$LABEL" -R "$repo" --color 1D76DB \
      --description "Filed from the work machine; the home machine picks it up." >/dev/null 2>&1
    add_label "$url" || echo "$LABEL label not added; the issue is filed: $url"
    ;;
  *)
    echo "usage: work-machine-label.sh corporate | label <issue-url>" >&2
    exit 2
    ;;
esac
exit
