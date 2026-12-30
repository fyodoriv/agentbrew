# shellcheck shell=bash
# Sourced by orca-worktree-gc.sh and by the quota-sprint skill's reap.sh.
# Keep it a plain function: macOS /bin/bash 3.2, no side effects.

# Is an ignored entry rebuildable? node_modules, __pycache__ and a few files count
# at any depth. Build outputs and caches count at the repo top level only, so an
# ignored reports/out/ or data/build/ keeps the worktree.
rebuildable() {
  local p=${1%/} base
  base=${p##*/}
  case "$base" in
    node_modules|__pycache__|.DS_Store|*.pyc|*.tsbuildinfo) return 0 ;;
  esac
  case "$p" in */*) return 1 ;; esac
  case "$p" in
    target|dist|build|out|.next|.nuxt|.turbo|.cache|.parcel-cache|.vite|.vitest|coverage|\
    .venv|venv|.pytest_cache|.mypy_cache|.ruff_cache|.tox|.gradle) return 0 ;;
  esac
  return 1
}
