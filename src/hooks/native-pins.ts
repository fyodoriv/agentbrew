import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import semver from "semver";
import { findNativeHookBinary } from "./native-entry.js";

const tap = "fyodoriv/tap";
const formula = `${tap}/agentbrew-hook`;
const repair = `brew upgrade ${formula}`;

function run(program: string, args: string[], timeout = 5000): string | undefined {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: "1" },
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

// Read the local tap only. The release job's formula installs the downloaded binary.
function upgradeAvailable(binary: string): boolean {
  const current = semver.valid(run(binary, ["--version"]));
  if (!current) return false;
  const repo = run("brew", ["--repository", tap]);
  if (!repo || !isAbsolute(repo)) return false;
  try {
    const text = readFileSync(join(repo, "Formula/agentbrew-hook.rb"), "utf8");
    const version = semver.valid(text.match(/^\s*version "([\d.]+)"\s*$/m)?.[1]);
    return (
      !!version &&
      semver.gt(version, current) &&
      /^\s*def install\s+bin\.install "agentbrew-hook"\s+end\s*$/m.test(text)
    );
  } catch {
    return false;
  }
}

/** Only sync may upgrade. An unavailable check never prevents script deployment. */
export function nativePinWarning(
  dir: string,
  mode: "sync" | "preview" | "doctor",
  sources: string[] = [],
): string | undefined {
  const binary = findNativeHookBinary();
  if (!binary) return;
  const check = () => run(binary, ["pins", "--check", dir, ...sources]);
  let drift = check();
  if (drift && mode === "sync" && upgradeAvailable(binary)) {
    if (run("brew", ["upgrade", formula], 120_000) !== undefined) drift = check();
  }
  if (drift === "") return;
  if (drift === undefined) return `Cannot verify native hook pins. Hooks may run slowly. Run: ${repair}`;
  const count = drift.split("\n").length;
  return `${count} ${count === 1 ? "hook runs" : "hooks run"} slowly via Bash. Run: ${repair}`;
}
