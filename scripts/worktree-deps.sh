#!/usr/bin/env bash
# Install node_modules in an agentbrew checkout or worktree, fast.
#
# 1. When the lock and installed package versions match the last install,
#    keep node_modules and exit. node_modules/.worktree-deps-lock.json
#    holds the lockfile of that install.
# 2. In a worktree whose package-lock.json matches the main checkout's, clone
#    the main checkout's node_modules with an APFS copy-on-write clone. One
#    clonefile(2) call on the directory clones the whole tree in the kernel, in
#    about 1 s; `cp -cR` clones file by file and takes about 15 s, so it is
#    only the fallback. The clone is a real copy, so tests see a normal tree; a
#    symlinked node_modules breaks src/cli.test.ts.
# 3. Otherwise run `npm ci --prefer-offline --no-audit --no-fund`.
#
# An install whose version comparison did not finish leaves a "pending" mark,
# node_modules/.worktree-deps-pending.json, so the next run only compares.
#
# Usage: run from the checkout or worktree root.
#   bash scripts/worktree-deps.sh [main-checkout]
# The main checkout defaults to the first entry of `git worktree list`.
# WORKTREE_DEPS_NPM overrides the npm binary for installs and comparison queries.
# WORKTREE_DEPS_PYTHON overrides python3, which makes the clonefile(2) call.
#
# <!-- scope: human-approved task worktree-deps-apfs-clone; this file closes it -->
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
npm_bin="${WORKTREE_DEPS_NPM:-npm}"
python_bin="${WORKTREE_DEPS_PYTHON:-python3}"
target="$PWD"
stamp="$target/node_modules/.worktree-deps-lock.json"
pending="$target/node_modules/.worktree-deps-pending.json"
# What a comparison timeout means at the current step.
on_timeout="retry this script, no reinstall needed"
main="${1:-}"
if [[ -z "$main" ]]; then
  main="$(git worktree list --porcelain | sed -n '1s/^worktree //p')"
fi

# Exit 75 means npm timed out and nothing was compared: retry, do not reinstall.
verified_versions() {
  local status=0
  node "$script_dir/check-locked-dependencies.mjs" "$1" "$npm_bin" "${@:2}" || status=$?
  if ((status == 75)); then
    echo "worktree-deps: npm comparison timed out; $on_timeout" >&2
    exit 75
  fi
  return "$status"
}

publish_verified_stamp() {
  # A timeout exits inside the comparison and leaves this mark for the next run.
  if [[ -d "$target/node_modules" && ! -L "$target/node_modules" ]]; then
    rm -f "$pending"
    cp "$target/package-lock.json" "$pending"
  fi
  on_timeout="the install is kept; retry this script: it only compares, no reinstall"
  if ! verified_versions "$target" --publish-worktree-stamp; then
    rm -f "$pending"
    echo "worktree-deps: could not qualify this install; check the reason above and run npm ci" >&2
    exit 1
  fi
  rm -f "$pending"
}

npm_ci() {
  echo "worktree-deps: $1; running npm ci"
  local before
  before="$(cksum <"$target/package-lock.json")"
  "$npm_bin" ci --prefer-offline --no-audit --no-fund
  if [[ "$(cksum <"$target/package-lock.json")" != "$before" ]]; then
    echo "worktree-deps: npm ci changed package-lock.json; check git diff before you keep it" >&2
    exit 1
  fi
  publish_verified_stamp
}

# Clone directory $1 to the new path $2 with one clonefile(2) call (macOS only).
clone_tree() {
  "$python_bin" -I -c 'import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
sys.exit(1 if libc.clonefile(sys.argv[1].encode(), sys.argv[2].encode(), 0) else 0)' "$1" "$2" 2>/dev/null
}

if [[ ! -f "$target/package-lock.json" ]]; then
  echo "worktree-deps: no package-lock.json in $target" >&2
  exit 1
fi
# `npm ci` through a linked node_modules can empty another checkout's folder, so
# remove the link (no trailing slash: never its content) before any mark is read.
if [[ -L "$target/node_modules" ]]; then
  echo "worktree-deps: node_modules is a symbolic link; removing the link to make a real folder here"
  rm "$target/node_modules"
fi
if [[ -L "$stamp" || ( -e "$stamp" && ! -f "$stamp" ) ]]; then
  echo "worktree-deps: the readiness stamp is not a regular file" >&2
  exit 1
fi
if [[ -d "$target/node_modules" ]] && cmp -s "$target/package-lock.json" "$stamp"; then
  # A timeout exits inside the comparison and keeps the pending mark.
  if ! verified_versions "$target"; then
    rm -f "$pending"
    echo "worktree-deps: stamped dependencies differ from the lock; run npm ci" >&2
    exit 1
  fi
  rm -f "$pending"
  echo "worktree-deps: node_modules already matches package-lock.json; nothing to do"
  exit 0
fi
if [[ -f "$pending" && ! -L "$pending" ]] && cmp -s "$target/package-lock.json" "$pending"; then
  on_timeout="the install is kept; retry this script: it only compares, no reinstall"
  if verified_versions "$target" --publish-worktree-stamp; then
    rm -f "$pending"
    echo "worktree-deps: compared the earlier install with package-lock.json; it matches"
    exit 0
  fi
  rm -f "$pending"
  echo "worktree-deps: the earlier install does not match package-lock.json; installing again"
fi
if [[ "$(cd "$main" && pwd -P)" == "$(pwd -P)" ]]; then
  npm_ci "this is the main checkout"
  exit 0
fi
if [[ ! -d "$main/node_modules" ]]; then
  npm_ci "main checkout has no node_modules"
  exit 0
fi
if ! cmp -s "$target/package-lock.json" "$main/package-lock.json"; then
  edited=0
  git -C "$target" diff --quiet HEAD -- package-lock.json 2>/dev/null || edited=$?
  if ((edited == 1)); then
    echo "worktree-deps: package-lock.json has uncommitted changes here (\`npm install\` can rewrite it)."
    echo "worktree-deps: if you did not change dependencies, run \`git restore package-lock.json\`, then this script"
  fi
  npm_ci "package-lock.json differs from the main checkout"
  exit 0
fi

on_timeout="nothing was installed here; retry this script"
if ! verified_versions "$main"; then
  npm_ci "main checkout dependencies failed version verification"
  exit 0
fi

# Clone to a temporary name, then move it into place, so an interrupted clone
# never leaves a node_modules with a valid stamp.
tmp="$target/.node_modules.worktree-deps.$$"
rm -rf "$tmp" "$target/node_modules"
if clone_tree "$main/node_modules" "$tmp"; then
  how="clonefile(2)"
else
  rm -rf "$tmp"
  if cp -cR "$main/node_modules" "$tmp" 2>/dev/null; then
    how="cp -cR"
  else
    rm -rf "$tmp"
    npm_ci "copy-on-write clone failed"
    exit 0
  fi
fi
# A cloned donor stamp never qualifies this target.
copied_stamp="$tmp/.worktree-deps-lock.json"
if [[ -e "$copied_stamp" || -L "$copied_stamp" ]]; then
  rm "$copied_stamp"
fi
mv "$tmp" "$target/node_modules"
publish_verified_stamp
echo "worktree-deps: cloned node_modules with $how from $main (lockfiles match)"
