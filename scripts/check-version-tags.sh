#!/usr/bin/env bash
# Check published history or a proposed range in a checkout with release tags.
set -euo pipefail
if [[ "$(git rev-parse --is-shallow-repository)" != false ]]; then
  echo "Version checks require full history and release tags." >&2
  exit 1
fi

version_at() {
  git show "$1:package.json" | jq -er '.version | select(type == "string" and length > 0)'
}

commits=$(git rev-list --full-history "$@" -- package.json)
missing=0
for commit in $commits; do
  version=$(version_at "$commit")
  parents=$(git show -s --format=%P "$commit")
  # A merge can inherit a release from either parent.
  for parent in $parents; do
    if git cat-file -e "$parent:package.json" 2>/dev/null; then
      previous=$(version_at "$parent")
      if [[ "$previous" == "$version" ]]; then continue 2; fi
    fi
  done
  tag="refs/tags/v$version"
  if ! git check-ref-format "$tag" || ! target=$(git rev-parse --verify --quiet "$tag^{commit}") || [[ "$target" != "$commit" ]]; then
    echo "$commit needs v$version"
    missing=$((missing + 1))
  fi
done
echo "Untagged package version changes: $missing"
[[ "$missing" == 0 ]]
