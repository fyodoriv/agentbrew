import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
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
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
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

function restoreHook(link: string, target: string): string {
  const temporary = `${link}.${randomUUID()}`;
  try {
    symlinkSync(target, temporary);
    try {
      renameSync(temporary, link);
    } finally {
      rmSync(temporary, { force: true });
    }
    if (semver.valid(run(link, ["--version"]))) return `Previous hook program restored. Retry: ${repair}`;
  } catch {
    // An unusable link must stop sync before it deploys more hooks.
  }
  throw new Error(`Cannot restore agentbrew-hook. Run: brew reinstall ${formula}`);
}

/** Only sync may upgrade. Keep the known working keg until the PATH link is verified. */
export function nativePinWarning(
  dir: string,
  mode: "sync" | "preview" | "doctor",
  sources: string[] = [],
  upgradeTimeoutMs = 120_000,
): string | undefined {
  const binary = findNativeHookBinary();
  if (!binary) return;
  const check = () => run(binary, ["pins", "--check", dir, ...sources]);
  let drift = check();
  if (drift && mode === "sync" && upgradeAvailable(binary)) {
    // A standalone file has no separate keg to restore.
    if (lstatSync(binary).isSymbolicLink()) {
      const target = realpathSync(binary);
      run("brew", ["upgrade", formula], upgradeTimeoutMs);
      if (!semver.valid(run(binary, ["--version"]))) return restoreHook(binary, target);
      drift = check();
    }
  }
  if (drift === "") return;
  if (drift === undefined) return `Cannot verify native hook pins. Hooks may run slowly. Run: ${repair}`;
  const count = drift.split("\n").length;
  return `${count} ${count === 1 ? "hook runs" : "hooks run"} slowly via Bash. Run: ${repair}`;
}
