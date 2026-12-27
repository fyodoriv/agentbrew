#!/bin/bash
# Build the agentbrew-hook release archive for one Rust target.
#
# Usage: bash scripts/build-agentbrew-hook.sh <version> <rust-target> <out-dir>
#
# Writes <out-dir>/agentbrew-hook-<version>-<rust-target>.tar.gz with the
# binary at its top level, and prints that path. The binary reports <version>.
# Build a Linux archive on Linux. An Apple silicon archive builds on a Mac,
# or on Linux with the tools from scripts/install-mac-cross-tools.sh on PATH.
# The script runs the binary to check its version. A Linux host cannot run a
# Mac binary, so there it reads the version mark in the file instead.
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

build=build
cross=false
if [[ "$target" == *-apple-darwin ]] && [ "$(uname -s)" != Darwin ]; then
  cross=true
  # Zig links the file and signs it ad hoc: an Apple silicon Mac kills a
  # program without a signature. rustc strips it and the signature stays valid.
  build=zigbuild
  export MACOSX_DEPLOYMENT_TARGET=11.0
fi

# The crate has no dependencies, so the build needs no network.
AGENTBREW_HOOK_VERSION="$version" cargo "$build" --locked --offline --release \
  --target "$target" --manifest-path "$crate/Cargo.toml" >&2

bin="$crate/target/$target/release/agentbrew-hook"
if [ "$cross" = true ]; then
  got="$(LC_ALL=C grep -a -o 'agentbrew-hook-version=[0-9.]*;' "$bin" || true)"
  got="${got#agentbrew-hook-version=}"
  got="${got%;}"
else
  got="$("$bin" --version)"
fi
if [ "$got" != "$version" ]; then
  echo "build-agentbrew-hook: the binary reports '$got', expected '$version'" >&2
  exit 1
fi

# An Apple silicon Mac kills an unsigned program, and Linux has no codesign:
# look for the magic number of the signature's CodeDirectory.
if [ "$cross" = true ] && ! LC_ALL=C grep -q -a $'\xfa\xde\x0c\x02' "$bin"; then
  echo "build-agentbrew-hook: the binary has no code signature" >&2
  exit 1
fi

mkdir -p "$out"
archive="$out/agentbrew-hook-$version-$target.tar.gz"
tar -czf "$archive" -C "$(dirname "$bin")" agentbrew-hook
echo "$archive"
