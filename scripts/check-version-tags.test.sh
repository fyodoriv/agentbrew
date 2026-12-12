#!/usr/bin/env bash
set -eu
check="$(cd "$(dirname "$0")" && pwd)/check-version-tags.sh"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"
git init -q
git config user.email test@example.com
git config user.name Tester
git config core.hooksPath /dev/null
git config commit.gpgsign false
git config tag.gpgsign false
commit() {
  printf '%s\n' "$1" > package.json
  git add package.json
  git commit -qm fixture
}
commit '{"version":"1.0.0"}'
base=$(git rev-parse HEAD)
commit '{"version":"2.0.0"}'
bump=$(git rev-parse HEAD)
commit '{"description":"metadata only","version":"2.0.0"}'
git tag v2.0.0
git tag v2 "$bump"
reject() {
  if bash "$check" "$base..HEAD" >result 2>&1; then exit 1; fi
  grep -F "$bump needs v2.0.0" result
}
reject
git tag -d v2.0.0 >/dev/null
reject
git tag -a v2.0.0 -m release "$bump"
bash "$check" "$base..HEAD"
git tag -d v2.0.0 >/dev/null
git tag v2.0.0 "$bump"
bash "$check" --since=30.days "$base..HEAD"
