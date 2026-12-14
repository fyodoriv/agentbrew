#!/usr/bin/env node
// Print the Homebrew formula for one agentbrew-hook release.
// Run by the release job after it attached the binaries to the GitHub
// Release. The pure functions are pinned by src/agentbrew-hook-formula.test.ts.
//
// Usage:
//   node scripts/agentbrew-hook-formula.mjs <version> <sha256sums-file>
//     <sha256sums-file> holds `sha256sum` lines for the release archives
//     that scripts/build-agentbrew-hook.sh wrote, one per platform.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

/** Each platform the formula installs on, with the Rust target built for it. */
export const PLATFORMS = [
  { os: "on_macos", cpu: "on_arm", target: "aarch64-apple-darwin" },
  { os: "on_linux", cpu: "on_intel", target: "x86_64-unknown-linux-musl" },
];

/** @param {string} version @param {string} target */
export function archiveName(version, target) {
  return `agentbrew-hook-${version}-${target}.tar.gz`;
}

/**
 * Read `sha256sum` output into a map from archive name to digest.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseSha256Sums(text) {
  /** @type {Record<string, string>} */
  const sums = {};
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match) sums[basename(match[2])] = match[1];
  }
  return sums;
}

/**
 * The formula text. Throws when a platform has no digest, so a release never
 * publishes a formula that fails on one of its platforms.
 * @param {{ version: string, sums: Record<string, string>, repo?: string }} input
 */
export function hookFormula({ version, sums, repo = "fyodoriv/agentbrew" }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a release version: ${version}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`not a GitHub repository: ${repo}`);
  const blocks = PLATFORMS.map(({ os, cpu, target }) => {
    const name = archiveName(version, target);
    const sha256 = sums[name];
    if (!/^[0-9a-f]{64}$/.test(sha256 ?? "")) throw new Error(`no sha256 for ${name}`);
    return `  ${os} do
    ${cpu} do
      url "https://github.com/${repo}/releases/download/v${version}/${name}"
      sha256 "${sha256}"
    end
  end
`;
  });
  return `# Written by agentbrew's release-on-need workflow. Do not edit by hand.
class AgentbrewHook < Formula
  desc "Native entry point that runs agentbrew's agent hooks"
  homepage "https://github.com/${repo}"
  version "${version}"
  license "MIT"

${blocks.join("\n")}
  def install
    bin.install "agentbrew-hook"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/agentbrew-hook --version").strip
  end
end
`;
}

function main(argv) {
  const [version, sumsFile] = argv;
  if (!version || !sumsFile || argv.length !== 2) {
    console.error("usage: agentbrew-hook-formula.mjs <version> <sha256sums-file>");
    return 2;
  }
  const sums = parseSha256Sums(readFileSync(sumsFile, "utf8"));
  process.stdout.write(hookFormula({ version, sums, repo: process.env.GITHUB_REPOSITORY || undefined }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
