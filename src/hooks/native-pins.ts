import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import semver from "semver";
import { cacheGitEnv } from "../mcp/git-ref.js";
import { findNativeHookBinary } from "./native-entry.js";

const tap = "fyodoriv/tap";
const formula = `${tap}/agentbrew-hook`;
const repair = `brew upgrade ${formula}`;

function run(program: string, args: string[], timeout = 5000, env = process.env): string | undefined {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function readFormula(repo: string) {
  const text = readFileSync(join(repo, "Formula/agentbrew-hook.rb"), "utf8");
  const version = semver.valid(text.match(/^\s*version "([\d.]+)"\s*$/m)?.[1]);
  return { text, version };
}

function upgradeAvailable(binary: string, timeout: number): boolean {
  const current = semver.valid(run(binary, ["--version"]));
  if (!current) return false;
  const repo = run("brew", ["--repository", tap]);
  if (!repo || !isAbsolute(repo)) return false;
  try {
    let { text, version } = readFormula(repo);
    if (version && !semver.gt(version, current)) {
      const pull = run(
        "git",
        ["-C", repo, "pull", "--ff-only", "--quiet"],
        Math.min(timeout, 20_000),
        // A tap without its own .git must not pull an enclosing repository.
        { ...cacheGitEnv({ unattended: true }), GIT_CEILING_DIRECTORIES: dirname(realpathSync(repo)) },
      );
      if (pull === undefined) return false;
      ({ text, version } = readFormula(repo));
    }
    return (
      !!version &&
      semver.gt(version, current) &&
      /^\s*def install\s+bin\.install "agentbrew-hook"\s+end\s*$/m.test(text)
    );
  } catch {
    return false;
  }
}

// Resolve both ends so a linked Cellar works and a link out of a keg does not.
function formulaTarget(binary: string): string | undefined {
  try {
    if (!lstatSync(binary).isSymbolicLink()) return;
    const cellar = run("brew", ["--cellar"]);
    if (!cellar || !isAbsolute(cellar)) return;
    const target = realpathSync(binary);
    const path = relative(realpathSync(cellar), target);
    // Homebrew appends _N to the version for a formula revision.
    if (/^agentbrew-hook\/\d+\.\d+\.\d+(?:_\d+)?\//.test(path)) return target;
  } catch {
    // Unknown ownership permits advice only.
  }
  return undefined;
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
  if (drift && mode === "sync") {
    const target = formulaTarget(binary);
    if (target && upgradeAvailable(binary, upgradeTimeoutMs)) {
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
