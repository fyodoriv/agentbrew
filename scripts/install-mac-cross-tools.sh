#!/bin/bash
# Install the tools that build an Apple silicon program on x86_64 Linux.
#
# Usage: bash scripts/install-mac-cross-tools.sh <dir>
#
# Downloads Zig and cargo-zigbuild into <dir>, checks each archive against the
# SHA-256 below before it unpacks it, and prints the two directories to put on
# PATH, one per line. Zig links the program and signs it ad hoc, which an
# Apple silicon Mac requires, and ships the libSystem stub, so no Apple SDK is
# needed. To raise a version, change its version and SHA-256 together.
set -euo pipefail

zig_version=0.16.0
zig_sha256=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00
zigbuild_version=0.25.1
zigbuild_sha256=20a4b392889ff06823585df5df214db0ba10d083763efe2aa52f097f3fbb6715

if [ "$#" -ne 1 ]; then
  echo "usage: install-mac-cross-tools.sh <dir>" >&2
  exit 64
fi
mkdir -p "$1"
dir="$(cd "$1" && pwd)"

fetch() { # <url> <sha256> <file>
  curl --fail --silent --show-error --location --proto '=https' --retry 3 --output "$3" "$1"
  echo "$2  $3" | sha256sum --check --status || {
    echo "install-mac-cross-tools: wrong SHA-256 for $1" >&2
    exit 1
  }
  tar -xJf "$3" -C "$dir"
}

zig="zig-x86_64-linux-$zig_version"
zigbuild="cargo-zigbuild-x86_64-unknown-linux-musl"
fetch "https://ziglang.org/download/$zig_version/$zig.tar.xz" "$zig_sha256" "$dir/zig.tar.xz"
fetch "https://github.com/rust-cross/cargo-zigbuild/releases/download/v$zigbuild_version/$zigbuild.tar.xz" \
  "$zigbuild_sha256" "$dir/cargo-zigbuild.tar.xz"

# cargo-zigbuild's archive holds one directory with the program in it.
printf '%s\n' "$dir/$zig" "$dir/$zigbuild"
