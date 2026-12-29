import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { logSkipped } from "./core/logger.js";
import type { DriftItem } from "./drift.js";
import { staleRuntimeWarning } from "./hooks/stale-runtime.js";
import { AGENTBREW_SOURCE_CHECKOUTS } from "./paths.js";
import { expandHome } from "./utils.js";

/**
 * Build inputs: a commit that touches none of these leaves `dist/` current.
 * A test checks that every input of each shipped native binary is listed.
 */
export const BUILD_INPUTS = [
  "src",
  "commands",
  "templates",
  "scripts/stuck-watch-precheck.mjs",
  "package.json",
  "package-lock.json",
  "tsup.config.ts",
  "rust/checkup-run",
  "scripts/build-checkup-run.sh",
  "scripts/build-source.sh",
  "scripts/native-build-tools.mjs",
  "scripts/build-native-prebuilt.mjs",
  "native/checkup-run",
];

export const BUILD_INFO_FILE = "build-info.json";

// A standalone package carries its own hook files. Source builds read the
// checkout's hooks directly. Match the hook file rules in package.json.
const SNAPSHOT_INPUTS = [...BUILD_INPUTS, "hooks", ":(exclude,glob)hooks/**/*.test.sh"];

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): { status: number | null; out: string } {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", timeout: 5000, env });
  return { status: result.status, out: (result.stdout ?? "").trim() };
}

/** Package root of the running CLI when it runs from a built `dist/`; null under tsx/vitest. */
export function builtCliRoot(moduleUrl: string = import.meta.url): string | null {
  const dir = dirname(fileURLToPath(moduleUrl));
  return basename(dir) === "dist" ? dirname(dir) : null;
}

function readBuiltCommit(root: string): string | undefined {
  try {
    const info: unknown = JSON.parse(readFileSync(join(root, "dist", BUILD_INFO_FILE), "utf-8"));
    const commit = (info as { commit?: unknown }).commit;
    return typeof commit === "string" && commit.length > 0 ? commit : undefined;
  } catch (e) {
    logSkipped("cli-build-health/readBuiltCommit", e);
    return undefined;
  }
}

export function rebuildCommand(root: string): string {
  return `(cd ${root} && npm run build)`;
}

function changedSnapshotHead(built: string, sourceRoots: readonly string[]): string | undefined {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  for (const source of sourceRoots) {
    const readGit = (...args: string[]) => git(source, ["--no-replace-objects", ...args], env);
    if (
      !existsSync(join(source, ".git")) ||
      !isCanonicalOrigin(readGit("config", "--local", "--get-all", "remote.origin.url"))
    )
      continue;
    const remote = readGit("rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
    if (remote.status !== 0 || !remote.out) continue;
    if (built === remote.out) return;
    if (readGit("merge-base", "--is-ancestor", built, remote.out).status !== 0) continue;
    const changed = readGit("diff", "--quiet", "--no-ext-diff", built, remote.out, "--", ...SNAPSHOT_INPUTS);
    if (changed.status === 0) return;
    if (changed.status === 1) return remote.out;
  }
}

function isCanonicalOrigin(origin: ReturnType<typeof git>): boolean {
  return (
    origin.status === 0 &&
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)fyodoriv\/agentbrew(?:\.git)?\/?$/iu.test(
      origin.out,
    )
  );
}

function snapshotBuildDrift(root: string, sourceRoots: readonly string[]): DriftItem[] {
  const dist = join(root, "dist");
  if (!existsSync(join(dist, BUILD_INFO_FILE)) && !existsSync(join(dist, "cli.js"))) return [];
  const built = readBuiltCommit(root);
  const fix = "reinstall Agentbrew from your normal installation source";
  if (!built || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(built)) {
    return [
      { agent: "agentbrew", type: "cli-build", detail: `CLI build copy at ${root} has no build commit — ${fix}` },
    ];
  }
  const head = changedSnapshotHead(built, sourceRoots);
  if (!head) return [];
  const detail = `CLI at ${root} was built from ${built.slice(0, 8)} but saved origin/main is at ${head.slice(0, 8)}`;
  return [{ agent: "agentbrew", type: "cli-build", detail: `${detail} — ${fix}` }];
}

/**
 * Flag a CLI whose git checkout moved past the commit its `dist/` was built
 * from. `git checkout` alone leaves the old bundle running.
 */
export function checkCliBuildDrift(
  root: string | null = builtCliRoot(),
  sourceRoots: readonly string[] = AGENTBREW_SOURCE_CHECKOUTS.map((path) => expandHome(path)),
): DriftItem[] {
  if (!root) return [];
  if (!existsSync(join(root, ".git"))) return snapshotBuildDrift(root, sourceRoots);
  const head = git(root, ["rev-parse", "HEAD"]);
  if (head.status !== 0 || !head.out) return [];

  const fix = `run \`${rebuildCommand(root)}\``;
  const built = readBuiltCommit(root);
  if (!built) {
    return [{ agent: "agentbrew", type: "cli-build", detail: `CLI build at ${root} has no build record — ${fix}` }];
  }
  if (built === head.out) return [];

  const changed = git(root, ["diff", "--quiet", built, head.out, "--", ...BUILD_INPUTS]);
  if (changed.status === 0) return [];
  const detail =
    changed.status === 1
      ? `CLI at ${root} was built from ${built.slice(0, 8)} but the checkout is at ${head.out.slice(0, 8)}`
      : `CLI at ${root} was built from unknown commit ${built.slice(0, 8)}`;
  return [{ agent: "agentbrew", type: "cli-build", detail: `${detail} — ${fix}` }];
}

/** Rebuild the CLI in place. Returns true when `npm run build` succeeds. */
export function rebuildCli(root: string): boolean {
  if (!existsSync(join(root, ".git"))) return false;
  const result = spawnSync("npm", ["run", "build"], { cwd: root, stdio: ["inherit", 2, "inherit"] });
  return result.status === 0;
}

function quotePath(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/** Read only simple exec wrappers. Never evaluate shell expressions or run a PATH candidate. */
function pathTarget(entry: string): string | undefined {
  accessSync(entry, constants.X_OK);
  const target = realpathSync(entry);
  const file = statSync(target);
  if (!file.isFile()) return;
  if (target.endsWith("/dist/cli.js")) return target;
  if (file.size > 16384) return;
  const script = readFileSync(target, "utf8");
  const lines = script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (lines.length !== 1) return;
  const wrapper = /^exec\s+(?:(?:\/\S+\/)?node\s+)?(?:"(\/[^"$`\\]+)"|'(\/[^']+)'|(\/[\w./-]+))(?:\s+"\$@")?$/u;
  const match = wrapper.exec(lines[0]);
  if (!match) return;
  return realpathSync(match[1] ?? match[2] ?? match[3]);
}

function repairSource(root: string, sources: string[]): string | undefined {
  const pkg = join(root, "package.json");
  if (!statSync(pkg).isFile() || JSON.parse(readFileSync(pkg, "utf8")).name !== "agentbrew") return;
  const built = readBuiltCommit(root);
  if (built && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(built)) {
    return sources.find((candidate) => changedSnapshotHead(built, [candidate]));
  }
  if (!staleRuntimeWarning(root, sources)) return;
  return sources.find((candidate) => staleRuntimeWarning(root, [candidate]));
}

function pathRepairCommand(entry: string, root: string, source: string): string {
  const prefix = dirname(dirname(dirname(root)));
  const backup = !lstatSync(entry).isSymbolicLink() ? `ln ${quotePath(entry)} ${quotePath(`${entry}.bak`)} && ` : "";
  const repair =
    root === join(prefix, "lib/node_modules/agentbrew")
      ? `npm install --global --prefix ${quotePath(prefix)} ${quotePath(source)}`
      : `chmod +x dist/cli.js && ${backup}ln -sfn ${quotePath(join(source, "dist/cli.js"))} ${quotePath(entry)}`;
  return `(cd ${quotePath(source)} && npm run build && ${repair})`;
}

function pathBuildRoot(entry: string): string | undefined {
  if (!existsSync(entry)) return;
  const cli = pathTarget(entry);
  if (!cli?.endsWith("/dist/cli.js") || !statSync(cli).isFile()) return;
  return dirname(dirname(cli));
}

/** Inspect package links without executing any CLI discovered on PATH. */
export function checkPathBuildDrift(
  path = process.env.PATH ?? "",
  sources = AGENTBREW_SOURCE_CHECKOUTS.map((source) => expandHome(source)),
  running = builtCliRoot(),
): DriftItem[] {
  const results: DriftItem[] = [];
  const runningRoot = running && existsSync(running) ? realpathSync(running) : running;
  const repairSources = new Map<string, string | undefined>();
  for (const entry of new Set(path.split(delimiter).map((dir) => resolve(dir, "agentbrew")))) {
    try {
      const root = pathBuildRoot(entry);
      if (!root || root === runningRoot) continue;
      if (!repairSources.has(root)) repairSources.set(root, repairSource(root, sources));
      const source = repairSources.get(root);
      if (!source) continue;
      const detail = `PATH entry ${entry} — run \`${pathRepairCommand(entry, root, source)}\``;
      results.push({ agent: "agentbrew", type: "cli-build", detail });
    } catch (error) {
      logSkipped("status/inspect-path-cli", error);
    }
  }
  return results;
}
