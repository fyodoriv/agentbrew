#!/usr/bin/env node
// Decide whether main needs a release, and with which version.
// Run by .github/workflows/release-on-need.yml. The pure functions are
// pinned by src/release-on-need.test.ts.
//
// Rules (Conventional Commits 1.0.0, Semantic Versioning 2.0.0):
// - Release only when a commit since the last `v*` tag is feat, fix or perf,
//   or marks a breaking change (`type!:` or a `BREAKING CHANGE:` footer).
// - Breaking: minor while 0.x, else major. feat: minor. fix or perf: patch.
// - The base is the higher of the last tag and package.json. A package.json
//   version above every tag was never released, so it is released as is.
//
// Usage:
//   node scripts/release-on-need.mjs plan [--notes <file>]
//     Prints `key=value` lines for $GITHUB_OUTPUT: release, version, tag,
//     last_tag, reason. Writes the release notes to <file>. When nothing new
//     is due, it prints repair=true with the last tag's version and tag, so
//     the workflow can finish that release if it failed halfway.
//   node scripts/release-on-need.mjs gate <check-runs.json> <statuses.json> <own-check-name>
//     Exits 0 when every check on the commit passed, else prints why and exits 1.
//     It skips the release workflow's own jobs: <own-check-name> and every
//     check named "<own-check-name>: ...".
//   node scripts/release-on-need.mjs formula <version> <url> <sha256>
//     Prints the Homebrew formula for the release tarball.
//   TAP_TOKEN=... node scripts/release-on-need.mjs tap <version> <url> <tarball>
//     Writes the formula for the published tarball to the Homebrew tap.
//     Prints created, updated, unchanged, or refused when the tap already
//     has a newer version; exits 1 on any API error.
//   TAP_TOKEN=... node scripts/release-on-need.mjs tap-behind <version> <path>
//     Prints true when the tap file at <path> is missing or names a lower
//     version, else false.
//   node scripts/release-on-need.mjs hook-missing <version> <asset-names-file>
//     Prints each agentbrew-hook archive that the release still lacks, one
//     per line. <asset-names-file> lists the release's uploaded assets.
//   TAP_TOKEN=... node scripts/release-on-need.mjs hook-tap <version> <archives-dir>
//     Writes the agentbrew-hook formula to the Homebrew tap. <archives-dir>
//     holds the published agentbrew-hook archives, one per platform. Prints
//     and exits like `tap`.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { archiveName, hookFormula, PLATFORMS } from "./agentbrew-hook-formula.mjs";

/** Checks that must exist and pass on the commit before it is released. */
export const REQUIRED_CHECKS = ["Linux verification", "Linux hook fixtures", "No private identity / content leaks"];

/**
 * The macOS rerun watcher's job (#2626). The watcher runs only when a watched
 * workflow ends non-success; its check lands on main's head and nothing
 * restarts it, so it must never gate a release.
 */
export const MACOS_RERUN_CHECK = "Rerun a capacity-cancelled macOS job once";

const PASSING = new Set(["success", "skipped", "neutral"]);
const HEADER = /^(?<type>[a-z]+)(?:\([^)]*\))?(?<bang>!)?:\s/i;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:/m;

/** @param {string} version */
export function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) throw new Error(`not a release version: ${version}`);
  return match.slice(1, 4).map(Number);
}

/** @param {string} a @param {string} b */
export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * The release level one commit asks for.
 * @param {{ subject: string, body?: string }} commit
 * @returns {"major" | "minor" | "patch" | null}
 */
export function commitLevel({ subject, body = "" }) {
  const match = HEADER.exec(subject);
  if (match?.groups?.bang || BREAKING_FOOTER.test(body)) return "major";
  const type = match?.groups?.type.toLowerCase();
  if (type === "feat") return "minor";
  if (type === "fix" || type === "perf") return "patch";
  return null;
}

/** @param {string} version @param {"major" | "minor" | "patch"} level */
export function bump(version, level) {
  const [major, minor, patch] = parseVersion(version);
  // Semantic Versioning 2.0.0 item 4: while 0.x, a breaking change bumps minor.
  if (level === "major" && major === 0) level = "minor";
  if (level === "major") return `${major + 1}.0.0`;
  if (level === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/**
 * @param {{ lastTag: string | null, packageVersion: string, commits: { subject: string, body?: string }[] }} input
 * @returns {{ release: boolean, version?: string, reason: string }}
 */
export function planRelease({ lastTag, packageVersion, commits }) {
  const levels = commits.map(commitLevel).filter(Boolean);
  if (levels.length === 0) {
    return { release: false, reason: `no feat, fix, perf or breaking commit since ${lastTag ?? "the first commit"}` };
  }
  const level = levels.includes("major") ? "major" : levels.includes("minor") ? "minor" : "patch";
  if (!lastTag || compareVersions(packageVersion, lastTag) > 0) {
    return {
      release: true,
      version: parseVersion(packageVersion).join("."),
      reason: "package.json names an unreleased version",
    };
  }
  return { release: true, version: bump(lastTag, level), reason: `${level} change since ${lastTag}` };
}

/**
 * Why the commit is not safe to release, or null when it is.
 * @param {{ checkRuns: { name: string, status: string, conclusion: string | null }[], statuses?: { context: string, state: string }[], ownCheck: string, required?: string[] }} input
 */
export function gateProblem({ checkRuns, statuses = [], ownCheck, required = REQUIRED_CHECKS }) {
  // The release workflow's later jobs are named "<ownCheck>: ...". A failed
  // one must not stop the run that repairs it. The macOS rerun watcher starts
  // only when a watched run ends non-success, so its check is open or red on
  // main's head with nothing to restart it; it never gates a release.
  const runs = checkRuns.filter(
    (run) => run.name !== ownCheck && !run.name.startsWith(`${ownCheck}: `) && run.name !== MACOS_RERUN_CHECK,
  );
  const pending = runs.filter((run) => run.status !== "completed").map((run) => run.name);
  if (pending.length > 0) return `checks still running: ${pending.join(", ")}`;
  const failed = runs
    .filter((run) => !PASSING.has(run.conclusion ?? ""))
    .map((run) => `${run.name} (${run.conclusion})`);
  const badStatuses = statuses.filter((s) => s.state !== "success").map((s) => `${s.context} (${s.state})`);
  if (failed.length + badStatuses.length > 0) return `checks did not pass: ${[...failed, ...badStatuses].join(", ")}`;
  const missing = required.filter((name) => !runs.some((run) => run.name === name && run.conclusion === "success"));
  if (missing.length > 0) return `required checks missing: ${missing.join(", ")}`;
  return null;
}

/** @param {{ version: string, lastTag: string | null, commits: { subject: string }[], repo?: string, limit?: number }} input */
export function releaseNotes({ version, lastTag, commits, repo = "fyodoriv/agentbrew", limit = 300 }) {
  const sections = [
    ["Breaking changes", "major"],
    ["Features", "minor"],
    ["Fixes", "patch"],
  ];
  const lines = [];
  for (const [title, level] of sections) {
    const picked = commits.filter((c) => commitLevel(c) === level).map((c) => `- ${c.subject}`);
    if (picked.length === 0) continue;
    const shown = picked.slice(0, limit);
    if (picked.length > limit) shown.push(`- …and ${picked.length - limit} more`);
    lines.push(`## ${title}`, "", ...shown, "");
  }
  if (lastTag) lines.push(`Full list: https://github.com/${repo}/compare/${lastTag}...v${version}`, "");
  return lines.join("\n");
}

/** @param {{ version: string, url: string, sha256: string }} input */
export function formula({ version, url, sha256 }) {
  parseVersion(version);
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("sha256 must be 64 hex characters");
  if (!url.startsWith("https://github.com/")) throw new Error("url must be a GitHub release asset");
  return `# Written by agentbrew's release-on-need workflow. Do not edit by hand.
class Agentbrew < Formula
  desc "Sync skills, MCP servers, rules and commands across AI coding agents"
  homepage "https://github.com/fyodoriv/agentbrew"
  url "${url}"
  sha256 "${sha256}"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/agentbrew --version").strip
  end
end
`;
}

const HOOK_FORMULA_PATH = "Formula/agentbrew-hook.rb";

/**
 * The release version a tap formula installs, read from its download URL, or
 * null when it names none.
 * @param {string} formulaText
 */
export function formulaVersion(formulaText) {
  return /\/releases\/download\/v(\d+\.\d+\.\d+)\//.exec(formulaText)?.[1] ?? null;
}

/**
 * Whether the tap still needs the formula for `version`: it has no formula,
 * or its formula installs a lower version.
 * @param {{ version: string, formulaText: string | null }} input
 */
export function tapBehind({ version, formulaText }) {
  const current = formulaText === null ? null : formulaVersion(formulaText);
  return current === null || compareVersions(current, version) < 0;
}

/**
 * Read one tap file through the GitHub contents API.
 * @param {{ token: string, fetchImpl?: typeof fetch, repo?: string, path: string }} input
 * @returns {Promise<{ url: string, headers: Record<string, string>, text: string | null, sha?: string }>}
 */
async function readTap({ token, fetchImpl = fetch, repo = "fyodoriv/homebrew-tap", path }) {
  if (!token) throw new Error("no tap token");
  const url = `https://api.github.com/repos/${repo}/contents/${path}`;
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "agentbrew-release-on-need",
    "x-github-api-version": "2022-11-28",
  };
  const current = await fetchImpl(url, { headers });
  if (current.status === 404) return { url, headers, text: null };
  if (current.status !== 200) throw new Error(`reading ${repo}/${path} failed: HTTP ${current.status}`);
  const body = await current.json();
  return { url, headers, text: Buffer.from(body.content, "base64").toString("utf8"), sha: body.sha };
}

/**
 * Write the formula to the Homebrew tap through the GitHub contents API.
 * Safe to repeat: an identical file is left alone, so a rerun of a release
 * whose tap push failed repairs it. A formula for a version below the tap's
 * is refused, so a late rerun of an old release never undoes a newer one.
 * Any API error throws, so the job fails loudly instead of leaving a stale
 * formula.
 * @param {{ formulaText: string, version: string, token: string, fetchImpl?: typeof fetch, repo?: string, path?: string, message?: string }} input
 * @returns {Promise<"created" | "updated" | "unchanged" | "refused">}
 */
export async function updateTap({
  formulaText,
  version,
  token,
  fetchImpl = fetch,
  repo = "fyodoriv/homebrew-tap",
  path = "Formula/agentbrew.rb",
  message = `agentbrew ${version}`,
}) {
  const { url, headers, text, sha } = await readTap({ token, fetchImpl, repo, path });
  if (text === formulaText) return "unchanged";
  const current = text === null ? null : formulaVersion(text);
  if (current !== null && compareVersions(current, version) > 0) return "refused";
  const content = Buffer.from(formulaText, "utf8").toString("base64");
  const put = await fetchImpl(url, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ message, content, ...(sha ? { sha } : {}) }),
  });
  if (!put.ok) throw new Error(`writing ${repo}/${path} failed: HTTP ${put.status}`);
  return sha ? "updated" : "created";
}

/**
 * The agentbrew-hook archives that a release still lacks.
 * @param {{ version: string, published: string[] }} input
 */
export function missingHookArchives({ version, published }) {
  parseVersion(version);
  const have = new Set(published);
  return PLATFORMS.map(({ target }) => archiveName(version, target)).filter((name) => !have.has(name));
}

/**
 * The agentbrew-hook formula for the published archives in `dir`. It hashes
 * the files as users download them. A missing archive throws, so the tap
 * never gets a formula that fails on one platform.
 * @param {{ version: string, dir: string, repo?: string }} input
 */
export function hookFormulaFromArchives({ version, dir, repo }) {
  /** @type {Record<string, string>} */
  const sums = {};
  for (const { target } of PLATFORMS) {
    const name = archiveName(version, target);
    let bytes;
    try {
      bytes = readFileSync(join(dir, name));
    } catch {
      throw new Error(`no published archive ${name}`);
    }
    sums[name] = createHash("sha256").update(bytes).digest("hex");
  }
  return hookFormula({ version, sums, repo });
}

function git(...args) {
  // Squash-merge bodies are long; a release after a long gap reads many.
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).trim();
}

/** The newest `v*` tag on HEAD's history, ignoring tags on HEAD itself so a re-run plans the same version. */
function lastReleaseTag() {
  const onHead = new Set(git("tag", "--points-at", "HEAD", "--list", "v*").split("\n").filter(Boolean));
  const tags = git("tag", "--merged", "HEAD", "--list", "v*")
    .split("\n")
    .filter((tag) => tag && !onHead.has(tag) && /^v\d+\.\d+\.\d+$/.test(tag));
  return tags.sort(compareVersions).at(-1) ?? null;
}

function commitsSince(tag) {
  const range = tag ? [`${tag}..HEAD`] : ["HEAD"];
  const raw = git("log", "--no-merges", "--format=%s%x1f%b%x1e", ...range);
  return raw
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject, body = ""] = entry.split("\x1f");
      return { subject: subject.trim(), body };
    });
}

/** The `hook-missing` command: print the archives the release still lacks. */
function hookMissing([version, namesFile]) {
  const published = readFileSync(namesFile, "utf8").split("\n").filter(Boolean);
  const missing = missingHookArchives({ version, published });
  if (missing.length > 0) console.log(missing.join("\n"));
}

/** The `hook-tap` command: write the agentbrew-hook formula for the published archives. */
async function hookTap([version, dir]) {
  const formulaText = hookFormulaFromArchives({ version, dir, repo: process.env.GITHUB_REPOSITORY || undefined });
  const result = await updateTap({
    formulaText,
    version,
    token: process.env.TAP_TOKEN ?? "",
    path: HOOK_FORMULA_PATH,
    message: `agentbrew-hook ${version}`,
  });
  console.log(result);
}

/** The `tap-behind` command: print whether the tap still needs `version` at `path`. */
async function tapBehindCommand([version, path]) {
  parseVersion(version);
  const { text } = await readTap({ token: process.env.TAP_TOKEN ?? "", path });
  console.log(tapBehind({ version, formulaText: text }));
}

const HOOK_COMMANDS = new Map([
  ["hook-missing", hookMissing],
  ["hook-tap", hookTap],
  ["tap-behind", tapBehindCommand],
]);

/**
 * The `plan` command's `key=value` lines.
 * @param {{ plan: { release: boolean, version?: string, reason: string }, lastTag: string | null }} input
 */
function planLines({ plan, lastTag }) {
  const out = [`release=${plan.release}`, `last_tag=${lastTag ?? ""}`, `reason=${plan.reason}`];
  if (plan.release) out.push(`version=${plan.version}`, `tag=v${plan.version}`);
  // Nothing new: name the newest release, so a run after main moved on can
  // still finish it when it failed halfway.
  else if (lastTag) out.push("repair=true", `version=${parseVersion(lastTag).join(".")}`, `tag=${lastTag}`);
  return out;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "plan") {
    const notesIndex = rest.indexOf("--notes");
    const lastTag = lastReleaseTag();
    const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
    const commits = commitsSince(lastTag);
    const plan = planRelease({ lastTag, packageVersion, commits });
    if (plan.release && notesIndex >= 0) {
      writeFileSync(rest[notesIndex + 1], releaseNotes({ version: plan.version, lastTag, commits }));
    }
    console.log(planLines({ plan, lastTag }).join("\n"));
    return 0;
  }
  if (command === "gate") {
    const [runsFile, statusesFile, ownCheck] = rest;
    const checkRuns = JSON.parse(readFileSync(runsFile, "utf8")).check_runs;
    const statuses = JSON.parse(readFileSync(statusesFile, "utf8")).statuses ?? [];
    const problem = gateProblem({ checkRuns, statuses, ownCheck });
    if (problem) {
      console.log(problem);
      return 1;
    }
    console.log("every check passed");
    return 0;
  }
  if (command === "formula") {
    const [version, url, sha256] = rest;
    process.stdout.write(formula({ version, url, sha256 }));
    return 0;
  }
  if (command === "tap") {
    const [version, url, tarball] = rest;
    // Hash the published bytes: they are what brew downloads.
    const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    const formulaText = formula({ version, url, sha256 });
    console.log(await updateTap({ formulaText, version, token: process.env.TAP_TOKEN ?? "" }));
    return 0;
  }
  const hookCommand = HOOK_COMMANDS.get(command);
  if (hookCommand) {
    await hookCommand(rest);
    return 0;
  }
  console.error(
    "usage: release-on-need.mjs plan [--notes <file>] | gate <runs.json> <statuses.json> <own-check> | formula <version> <url> <sha256> | tap <version> <url> <tarball> | hook-missing <version> <asset-names-file> | hook-tap <version> <archives-dir> | tap-behind <version> <path>",
  );
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
