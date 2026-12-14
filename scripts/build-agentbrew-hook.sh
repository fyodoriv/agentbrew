#!/bin/bash
# Build the agentbrew-hook release archive for one Rust target.
#
# Usage: bash scripts/build-agentbrew-hook.sh <version> <rust-target> <out-dir>
#
# Writes <out-dir>/agentbrew-hook-<version>-<rust-target>.tar.gz with the
# binary at its top level, and prints that path. The binary reports <version>.
# The release job runs this once per platform, on a runner of that platform,
# so the script also runs the binary to check its version.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: build-agentbrew-hook.sh <version> <rust-target> <out-dir>" >&2
  exit 64
fi
version="$1"
target="$2"
out="$3"

if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-agentbrew-hook: not a release version: $version" >&2
  exit 64
fi
if ! [[ "$target" =~ ^[a-z0-9_]+(-[a-z0-9_]+)+$ ]]; then
  echo "build-agentbrew-hook: not a Rust target: $target" >&2
  exit 64
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
crate="$root/rust/agentbrew-hook"

# The crate has no dependencies, so the build needs no network.
AGENTBREW_HOOK_VERSION="$version" cargo build --locked --offline --release \
  --target "$target" --manifest-path "$crate/Cargo.toml" >&2

bin="$crate/target/$target/release/agentbrew-hook"
got="$("$bin" --version)"
if [ "$got" != "$version" ]; then
  echo "build-agentbrew-hook: the binary reports '$got', expected '$version'" >&2
  exit 1
fi

mkdir -p "$out"
archive="$out/agentbrew-hook-$version-$target.tar.gz"
tar -czf "$archive" -C "$(dirname "$bin")" agentbrew-hook
echo "$archive"
