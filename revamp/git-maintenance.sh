#!/usr/bin/env bash
# Record a manually requested local-only maintenance pass. No scheduler is installed.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tests/helpers.bash
. "$here/tests/helpers.bash"

[ "$#" -eq 0 ] || { echo "usage: bash revamp/git-maintenance.sh" >&2; exit 64; }
schedule_profile_ok || exit "$?"
[ "$MAC_PROFILE" = personal ] || { echo "set REVAMP_MAC_PROFILE=personal to record a local-only pass" >&2; exit 2; }
git_maintenance_registrations_ok || exit "$?"
git_timers_off || exit "$?"

for repo in "${TOOL_REPOS[@]}"; do
  GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL='' \
    git -C "$repo" maintenance run --task=commit-graph --task=pack-refs
done

umask 077
mkdir -p "$(dirname "$GIT_MAINTENANCE_RECEIPT")"
if (set -o noclobber; printf 'completed_epoch\tmode\n' >"$GIT_MAINTENANCE_RECEIPT") 2>/dev/null; then
  :
elif [ "$(head -n 1 "$GIT_MAINTENANCE_RECEIPT")" != $'completed_epoch\tmode' ]; then
  echo "cannot use the local-only maintenance receipt" >&2
  exit 2
fi
printf '%s\tlocal-only\n' "$(date +%s)" >>"$GIT_MAINTENANCE_RECEIPT"
echo "Local-only Git maintenance passed."
