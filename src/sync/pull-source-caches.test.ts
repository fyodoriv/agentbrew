import { AsyncResource } from "node:async_hooks";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnreadableFileError } from "../core/unreadable-file.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const runtime = vi.hoisted(() => ({
  root: "",
  branch: "main" as string | undefined,
  update: vi.fn<() => Promise<"verified" | "refused-before-publication" | "partial-or-unknown">>(),
}));
vi.mock("../mcp/mcp-git.js", () => ({ GIT_CACHE_DIR: "/unused-fixture-root", updateMcpFromGit: runtime.update }));
vi.mock("../mcp/git-candidate.js", () => ({
  registeredRuntime: () => runtime.root,
  inspectRuntime: () => ({ branch: runtime.branch }),
}));
vi.mock("./mcp-sync.js", () => ({ syncMcpServers: vi.fn() }));
vi.mock("./rules-sync.js", () => ({ syncRules: vi.fn() }));
vi.mock("./skills-sync.js", () => ({ syncSkillsOrThrow: vi.fn() }));
vi.mock("./command-sync.js", () => ({ syncCommands: vi.fn() }));
vi.mock("./agents-sync.js", () => ({ syncAgentDefs: vi.fn() }));
vi.mock("./hooks-sync.js", () => ({ syncHooks: vi.fn() }));
vi.mock("./model-sync.js", () => ({ syncModels: vi.fn() }));
vi.mock("./instructions-sync.js", () => ({ syncInstructions: vi.fn() }));
vi.mock("../catalog/types.js", () => ({ loadCatalog: () => ({ skills: [], rules: [], mcp: [] }) }));

import {
  getSourceCacheDir,
  getSourceCachePath,
  indexAllSources,
  indexSource,
  isSourceFailed,
  resetSessionCache,
} from "../catalog/index-source.js";
import {
  releaseStaleSourceCheckout,
  SourceCheckoutLeaseRefusal,
  sourceCheckoutKey,
  withSourceCheckoutLeases,
} from "../catalog/source-checkout-lease.js";
import { readLock, writeLock } from "../lock.js";
import { defaultState, loadState, saveState } from "../state.js";
import type { Source } from "../types.js";
import { update } from "../update.js";
import { syncHooks } from "./hooks-sync.js";
import { pullReadCheckouts } from "./pull-source-caches.js";

let root: string;
let previousExit: typeof process.exitCode;
let retainFixture = false;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: "pipe",
    timeout: 10_000,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "agentbrew fixture",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "agentbrew fixture",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function commit(repo: string, body: string): string {
  const skill = join(repo, "skills", "fixture");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), `---\nname: fixture\ndescription: fixture\n---\n${body}\n`);
  git(repo, "add", "skills/fixture/SKILL.md");
  git(repo, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", body);
  return git(repo, "rev-parse", "HEAD");
}

function originRepo(name: string): { repo: string; source: Source } {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  commit(repo, "old fixture bytes");
  const source: Source = {
    url: pathToFileURL(repo).href,
    type: "url",
    skillsInstalled: ["fixture"],
    availableItems: [],
    addedAt: "2026-11-05",
  };
  return { repo, source };
}

function fixture(name = "origin"): { repo: string; source: Source; cache: string } {
  const { repo, source } = originRepo(name);
  const cache = getSourceCachePath(source);
  expect(cache).toBeDefined();
  return { repo, source, cache: cache! };
}

function rewriteOrigin(repo: string): string {
  const before = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "--quiet", "--orphan", "rewritten");
  const next = commit(repo, "rewritten fixture bytes");
  git(repo, "update-ref", "refs/heads/main", next, before);
  git(repo, "switch", "--quiet", "main");
  return next;
}

interface GatedGitCall {
  path: string;
  checkoutKey: string;
  args: string[];
  options: { cwd?: string; env?: NodeJS.ProcessEnv };
  callback: (error: Error | null, stdout: string, stderr: string) => void;
  completed: boolean;
}

function gatedGit() {
  const calls: GatedGitCall[] = [];
  let active = 0;
  let maxActive = 0;
  let maxSamePath = 0;
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    args: string[],
    options: GatedGitCall["options"],
    callback: GatedGitCall["callback"],
  ) => {
    const path = args[0] === "clone" ? args.at(-1)! : options.cwd!;
    const checkoutKey = args[0] === "clone" ? path : realpathSync.native(path);
    calls.push({ path, checkoutKey, args, options, callback: AsyncResource.bind(callback), completed: false });
    active += 1;
    maxActive = Math.max(maxActive, active);
    maxSamePath = Math.max(
      maxSamePath,
      calls.filter((call) => !call.completed && call.checkoutKey === checkoutKey).length,
    );
  }) as never);
  const release = (call: GatedGitCall) => {
    call.completed = true;
    active -= 1;
    try {
      const stdout = execFileSync("git", call.args, {
        ...call.options,
        encoding: "utf-8",
        stdio: "pipe",
        timeout: 10_000,
      });
      call.callback(null, stdout, "");
    } catch (error) {
      call.callback(error as Error, "", "fixture Git failed");
    }
  };
  const flush = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  const drain = async (completion?: Promise<unknown>) => {
    let finished = false;
    completion?.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    const end = Date.now() + 60_000;
    for (let round = 0; completion ? !finished : round < 30; round++) {
      for (const call of calls.filter((candidate) => !candidate.completed)) release(call);
      await flush();
      if (completion && !finished) {
        if (Date.now() >= end) throw new Error("fixture callback cleanup expired; invalid measurement");
        await new Promise((done) => setTimeout(done, 10));
      }
    }
    if (completion) await completion;
  };
  return { calls, release, flush, drain, maxActive: () => maxActive, maxSamePath: () => maxSamePath };
}

interface FixtureChildResult {
  code: number | null;
  output: string;
}

const REFRESH_FAILURE_PREFIX = "FIXTURE_B_FAILURE=";
const REFRESH_RESULT_PREFIX = "FIXTURE_B_RESULT=";
const REFRESH_ERRNOS = ["ENOENT", "EACCES", "EPERM", "EEXIST", "OTHER"];

function summarizeRefreshFailure(output: string): string {
  const records = output.split(/\r?\n/).filter((line) => line.startsWith(REFRESH_FAILURE_PREFIX));
  if (records.length !== 1) return "unclassified";
  const payload = records[0].slice(REFRESH_FAILURE_PREFIX.length);
  try {
    const { kind, errno } = JSON.parse(payload) as { kind?: unknown; errno?: unknown };
    const knownKind = kind === "lease-refusal" || kind === "other";
    const knownErrno = typeof errno === "string" && REFRESH_ERRNOS.includes(errno);
    if (knownKind && knownErrno && JSON.stringify({ kind, errno }) === payload) return `${kind}/${errno}`;
  } catch {
    return "unclassified";
  }
  return "unclassified";
}

function refreshFailureCatch(): string {
  return `.catch(error=>{
    let kind="other";
    let errno="OTHER";
    try {
      kind=error instanceof SourceCheckoutLeaseRefusal?"lease-refusal":"other";
      const code=error!==null&&typeof error==="object"?Object.getOwnPropertyDescriptor(error,"code")?.value:undefined;
      if(${JSON.stringify(REFRESH_ERRNOS)}.includes(code))errno=code;
    } catch {}
    console.error(${JSON.stringify(REFRESH_FAILURE_PREFIX)}+JSON.stringify({kind,errno}));
    console.error("fixture refresh failed");
    process.exitCode=1;
  });`;
}

function productionChild(home: string, code: string) {
  const repoRoot = process.cwd();
  const sourceRoot = pathToFileURL(`${join(repoRoot, "src")}/`).href;
  const isolatedCode = code.replaceAll('"./src/', `"${sourceRoot}`);
  const loader = pathToFileURL(join(repoRoot, "node_modules/tsx/dist/loader.mjs")).href;
  const child = spawn(process.execPath, ["--import", loader, "--input-type=module", "--eval", isolatedCode], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AGENTBREW_DIR: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let done = false;
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  const finished = new Promise<FixtureChildResult>((resolveChild) => {
    child.once("error", () => {
      done = true;
      resolveChild({ code: null, output: "fixture child spawn failed" });
    });
    child.once("close", (code) => {
      done = true;
      writeFileSync(join(root, `fixture-child-${child.pid}.log`), output);
      if (code !== 0) {
        retainFixture = true;
        console.log(`Fixture child log retained in ${root}`);
      }
      resolveChild({ code, output });
    });
  });
  return { finished, output: () => output, done: () => done };
}

async function fixtureHandshake(ready: () => boolean): Promise<void> {
  const end = Date.now() + 60_000;
  while (!ready()) {
    if (Date.now() >= end) throw new Error("fixture handshake expired; invalid measurement");
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

async function fixtureChildResult(child: ReturnType<typeof productionChild>): Promise<FixtureChildResult> {
  await fixtureHandshake(child.done);
  return child.finished;
}

async function cleanupFixtureChildren(children: ReturnType<typeof productionChild>[]): Promise<void> {
  try {
    await Promise.all(children.map(fixtureChildResult));
  } catch (error) {
    retainFixture = true;
    throw new Error(`fixture cleanup incomplete; retained ${root}`, { cause: error });
  }
}

function fixtureRecord<T>(result: FixtureChildResult, prefix: string): T {
  const line = result.output.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (!line && prefix === REFRESH_RESULT_PREFIX) {
    const exit = result.code ?? "unavailable";
    throw new Error(`refresh worker result absent (exit ${exit}, failure ${summarizeRefreshFailure(result.output)})`);
  }
  if (!line) throw new Error(`fixture outcome absent; inspect child logs in ${root}`);
  return JSON.parse(line.slice(prefix.length)) as T;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(execFile).mockReset();
  root = mkdtempSync(join(tmpdir(), "agentbrew-pull-780-"));
  retainFixture = false;
  previousExit = process.exitCode;
  process.exitCode = undefined;
  resetSessionCache();
  runtime.branch = "main";
  runtime.update.mockReset().mockResolvedValue("verified");
});

afterEach(() => {
  process.exitCode = previousExit;
  vi.unstubAllEnvs();
  if (!retainFixture) rmSync(root, { recursive: true, force: true });
});

describe("explicit pull source bytes (#780)", () => {
  it("fast-forwards a clean registered remote cache before reading artifacts", async () => {
    const { repo, source, cache } = fixture();
    const next = commit(repo, "new fixture bytes");
    resetSessionCache();
    const outcomes = (await indexAllSources([source], { explicitPull: true })) ?? [];
    expect(outcomes[0]).toMatchObject({ status: "refreshed", sha: next });
    expect(git(cache, "rev-parse", "HEAD")).toBe(next);
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toContain("new fixture bytes");
  });
  it("refreshes a cache even after a prior same-process source read", async () => {
    const { repo, source, cache } = fixture();
    const next = commit(repo, "new fixture bytes");
    await indexAllSources([source], { explicitPull: true });
    expect(git(cache, "rev-parse", "HEAD")).toBe(next);
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toContain("new fixture bytes");
  });

  it.each([
    { priorFetches: false, history: "first observed by this pull" },
    { priorFetches: true, history: "observed by two earlier fetches" },
  ])("realigns a managed cache after a rewrite $history (#987)", async ({ priorFetches }) => {
    const { repo, source, cache } = fixture();
    const old = git(cache, "rev-parse", "HEAD");
    let next = rewriteOrigin(repo);
    if (priorFetches) {
      git(cache, "fetch", "--quiet", "origin");
      next = commit(repo, "later rewritten fixture bytes");
      git(cache, "fetch", "--quiet", "origin");
      expect(git(cache, "rev-parse", "@{upstream}")).toBe(next);
    }
    const receipts = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const [outcome] = await indexAllSources([source], { explicitPull: true });
      receipts.push({
        status: outcome?.status,
        sha: outcome?.sha,
        head: git(cache, "rev-parse", "HEAD"),
        newBytes: readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8").includes(
          "rewritten fixture bytes",
        ),
        reportedRewrite: outcome?.reason.includes("history rewritten upstream; cache realigned"),
      });
    }
    expect(receipts).toEqual([
      { status: "refreshed", sha: next, head: next, newBytes: true, reportedRewrite: true },
      { status: "unchanged", sha: next, head: next, newBytes: true, reportedRewrite: false },
      { status: "unchanged", sha: next, head: next, newBytes: true, reportedRewrite: false },
    ]);
    expect(source.commitSha).toBe(next);
    expect(git(cache, "for-each-ref", "--format=%(objectname)", "refs/heads/salvage")).toBe(old);
  });

  it("preserves a cache with a local commit after an unrelated upstream rewrite (#987)", async () => {
    const { repo, source, cache } = fixture();
    const local = commit(cache, "local fixture commit");
    rewriteOrigin(repo);
    const [outcome] = await indexAllSources([source], { explicitPull: true });
    expect(outcome).toMatchObject({ status: "failed", sha: local });
    expect(git(cache, "rev-parse", "HEAD")).toBe(local);
    expect(git(cache, "for-each-ref", "--format=%(objectname)", "refs/heads/salvage")).toBe("");
  });

  it("preserves a dirty cache after an unrelated upstream rewrite (#987)", async () => {
    const { repo, source, cache } = fixture();
    const old = git(cache, "rev-parse", "HEAD");
    const skill = join(cache, "skills", "fixture", "SKILL.md");
    writeFileSync(skill, "local fixture edit\n");
    rewriteOrigin(repo);
    const [outcome] = await indexAllSources([source], { explicitPull: true });
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.sha).toBeUndefined();
    expect(git(cache, "rev-parse", "HEAD")).toBe(old);
    expect(readFileSync(skill, "utf-8")).toBe("local fixture edit\n");
  });

  it("preserves an ignored file that collides with rewritten upstream content (#987)", async () => {
    const { repo, source, cache } = fixture();
    const old = git(cache, "rev-parse", "HEAD");
    rewriteOrigin(repo);
    writeFileSync(join(repo, "incoming.txt"), "upstream tracked content\n");
    git(repo, "add", "incoming.txt");
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "add incoming path");
    writeFileSync(join(cache, ".git", "info", "exclude"), "/incoming.txt\n");
    const ignored = join(cache, "incoming.txt");
    writeFileSync(ignored, "local ignored content\n");
    expect(git(cache, "status", "--porcelain")).toBe("");
    const [outcome] = await indexAllSources([source], { explicitPull: true });
    expect(outcome).toMatchObject({ status: "failed", sha: old });
    expect(git(cache, "rev-parse", "HEAD")).toBe(old);
    expect(readFileSync(ignored, "utf-8")).toBe("local ignored content\n");
  });

  it("retains the cache when a previously fetched replacement branch disappears (#987)", async () => {
    const { repo, source, cache } = fixture();
    const old = git(cache, "rev-parse", "HEAD");
    const next = rewriteOrigin(repo);
    git(cache, "fetch", "--quiet", "origin");
    expect(git(cache, "rev-parse", "@{upstream}")).toBe(next);
    git(repo, "switch", "--quiet", "rewritten");
    git(repo, "update-ref", "-d", "refs/heads/main", next);
    const [outcome] = await indexAllSources([source], { explicitPull: true });
    expect(outcome).toMatchObject({ status: "failed", sha: old });
    expect(git(cache, "rev-parse", "HEAD")).toBe(old);
  });

  it("never records remote HEAD as the revision of older deployed cache bytes", async () => {
    const { repo, source, cache } = fixture();
    commit(repo, "new fixture bytes");
    saveState({ ...defaultState(), sources: [source] });
    await update({ skillName: "fixture" });
    const recorded = loadState()?.sources?.[0]?.commitSha;
    expect(recorded).toBe(git(cache, "rev-parse", "HEAD"));
  });

  it("reports a refused origin refresh without changing cache bytes or claiming completion", async () => {
    const { repo, source, cache } = fixture();
    const before = git(cache, "rev-parse", "HEAD");
    commit(repo, "new fixture bytes");
    git(cache, "remote", "set-url", "origin", join(root, "unrelated-origin"));
    saveState({ ...defaultState(), sources: [source] });
    const logs = vi.spyOn(console, "log");
    await update({ skillName: "fixture" });
    expect(process.exitCode).toBe(1);
    expect(git(cache, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toContain("old fixture bytes");
    expect(logs.mock.calls.flat().join("\n")).toContain("refresh errors");
    expect(logs.mock.calls.flat().join("\n")).not.toContain("✓ Update complete");
  });

  it("does not advance a lock to remote HEAD when local changes make the read revision unverified", async () => {
    const { repo, source, cache } = fixture();
    const before = git(cache, "rev-parse", "HEAD");
    writeLock({
      locked: [{ source: source.url, type: source.type, sha: before, skills: ["fixture"], lockedAt: "2026-11-05" }],
    });
    writeFileSync(join(cache, "skills", "fixture", "SKILL.md"), "owner work\n");
    commit(repo, "new fixture bytes");
    saveState({ ...defaultState(), sources: [source] });
    await update({ skillName: "fixture" });
    expect(readLock().locked[0]?.sha).toBe(before);
    expect(loadState()?.sources?.[0]?.commitSha).toBeUndefined();
  });

  it.each([
    "post-merge",
    "post-checkout",
  ] as const)("does not accept a revision when a fixture %s hook changes tracked artifact bytes", async (hookName) => {
    const { repo, source, cache } = fixture();
    const before = git(cache, "rev-parse", "HEAD");
    writeLock({
      locked: [{ source: source.url, type: source.type, sha: before, skills: ["fixture"], lockedAt: "2026-11-05" }],
    });
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, hookName), '#!/bin/sh\nprintf "fixture hook edit\\n" >> skills/fixture/SKILL.md\n', {
      mode: 0o755,
    });
    const config = join(root, "fixture.gitconfig");
    writeFileSync(config, `[core]\n\thooksPath = ${hooks}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    commit(repo, "new fixture bytes");
    if (hookName === "post-checkout") rmSync(cache, { recursive: true, force: true });
    const outcomes = await indexAllSources([source], { explicitPull: true });
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toContain("fixture hook edit");
    expect(git(cache, "status", "--porcelain")).toContain("skills/fixture/SKILL.md");
    expect(outcomes[0]?.status).not.toMatch(/^(refreshed|unchanged)$/);
    expect(outcomes[0]?.sha).toBeUndefined();
    expect(source.commitSha).toBeUndefined();
    saveState({ ...defaultState(), sources: [source] });
    await update({ skillName: "fixture" });
    expect(readLock().locked[0]?.sha).toBe(before);
    expect(loadState()?.sources?.[0]?.commitSha).toBeUndefined();
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toContain("fixture hook edit");
    expect(readFileSync(config, "utf-8")).toContain(hooks);
    expect(readFileSync(join(hooks, hookName), "utf-8")).toContain("fixture hook edit");
  });

  it("reports ownership of a local artifact checkout without silently pulling it", async () => {
    const { repo } = fixture();
    const logs = vi.spyOn(console, "log");
    const before = git(repo, "rev-parse", "HEAD");
    const result = await pullReadCheckouts(
      { ...defaultState(), commandSourceDirs: [{ label: "fixture", path: join(repo, "skills") }] },
      [],
      { dryRun: false },
    );
    expect(result).toEqual({ skipped: 1, failed: 0 });
    expect(logs.mock.calls.flat().join("\n")).toContain("owner-managed Git checkout");
    expect(logs.mock.calls.flat().join("\n")).toContain("agentbrew sync --pull");
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
  });

  it("uses the verified MCP updater and identifies artifact reads pinned inside the old runtime", async () => {
    const { repo } = fixture();
    runtime.root = repo;
    const state = {
      ...defaultState(),
      mcpServers: [
        {
          name: "fixture-mcp",
          command: "node",
          args: [join(repo, "server.js")],
          env: {},
          source: "user",
          gitUrl: pathToFileURL(repo).href,
          gitRef: "main",
        },
      ],
      skillSourceDirs: [{ label: "fixture-runtime", path: join(repo, "skills") }],
    };
    saveState(state);
    const before = git(repo, "rev-parse", "HEAD");
    const logs = vi.spyOn(console, "log");
    const result = await pullReadCheckouts(state, [], { dryRun: false });
    expect(runtime.update).toHaveBeenCalledExactlyOnceWith("fixture-mcp");
    expect(result).toEqual({ skipped: 1, failed: 0 });
    expect(logs.mock.calls.flat().join("\n")).toContain("explicit path retains MCP fixture-mcp's previous runtime");
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
  });

  it.each([
    { refusal: "updater", message: "retained runtime" },
    { refusal: "Agentfile", message: "fixture/Agentfile.yaml, line 2" },
  ])("reports $refusal refusal despite an earlier error", async ({ refusal, message }) => {
    const { repo } = fixture();
    runtime.root = repo;
    runtime.update.mockResolvedValue("refused-before-publication");
    if (refusal === "Agentfile") {
      runtime.update.mockRejectedValueOnce(
        new UnreadableFileError("fixture/Agentfile.yaml", {
          reason: "invalid YAML",
          mark: { line: 1 },
          snippet: "hidden",
        }),
      );
    }
    process.exitCode = 1;
    const state = {
      ...defaultState(),
      mcpServers: [
        { name: "fixture-mcp", command: "node", args: [], env: {}, source: "user", gitUrl: pathToFileURL(repo).href },
      ],
    };
    saveState(state);
    const logs = vi.spyOn(console, "log");
    expect(await pullReadCheckouts(state, [], { dryRun: false })).toEqual({ skipped: 0, failed: 1 });
    const output = logs.mock.calls.flat().join("\n");
    expect(output).toContain(message);
    expect(output).not.toMatch(/verified candidate update|hidden/);
  });

  it("refreshes source bytes and receipts without publishing an excluded MCP runtime", async () => {
    const { repo, source, cache } = fixture();
    writeLock({
      locked: [
        {
          source: source.url,
          type: source.type,
          sha: git(cache, "rev-parse", "HEAD"),
          skills: ["fixture"],
          lockedAt: "2026-11-05",
        },
      ],
    });
    runtime.root = repo;
    const state = {
      ...defaultState(),
      sources: [source],
      mcpServers: [
        {
          name: "fixture-mcp",
          command: "node",
          args: [join(repo, "server.js")],
          env: {},
          source: "user",
          gitUrl: pathToFileURL(repo).href,
          gitRef: "main",
        },
      ],
      skillSourceDirs: [{ label: "fixture-runtime", path: join(repo, "skills") }],
    };
    saveState(state);
    const server = JSON.stringify(loadState()?.mcpServers);
    const fresh = commit(repo, "new selected pull bytes");
    const runtimeBytes = readFileSync(join(repo, "skills/fixture/SKILL.md"), "utf8");
    const logs = vi.spyOn(console, "log");
    await update({ only: "skills,hooks", skillName: "fixture" });
    expect(runtime.update).not.toHaveBeenCalled();
    expect(git(repo, "rev-parse", "HEAD")).toBe(fresh);
    expect(readFileSync(join(repo, "skills/fixture/SKILL.md"), "utf8")).toBe(runtimeBytes);
    expect(JSON.stringify(loadState()?.mcpServers)).toBe(server);
    expect(git(cache, "rev-parse", "HEAD")).toBe(fresh);
    expect(readLock().locked.find((entry) => entry.source === source.url)?.sha).toBe(fresh);
    expect(logs.mock.calls.flat().join("\n")).toContain("MCP fixture-mcp — skipped: MCP module not selected");
    expect(logs.mock.calls.flat().join("\n")).not.toContain("Fast-forward this checkout explicitly");
  });

  it("reports a pinned MCP runtime without invoking an updater or changing its files", async () => {
    const { repo } = fixture();
    runtime.root = repo;
    runtime.branch = undefined;
    const state = {
      ...defaultState(),
      mcpServers: [
        { name: "fixture-mcp", command: "node", args: [], env: {}, source: "user", gitUrl: pathToFileURL(repo).href },
      ],
    };
    const logs = vi.spyOn(console, "log");
    expect(await pullReadCheckouts(state, [], { dryRun: false })).toEqual({ skipped: 1, failed: 0 });
    expect(runtime.update).not.toHaveBeenCalled();
    expect(logs.mock.calls.flat().join("\n")).toContain("pinned runtime");
  });

  it.each([
    "dirty",
    "diverged",
    "pinned",
  ] as const)("preserves a %s checkout and explains its decision", async (kind) => {
    const { repo, source, cache } = fixture();
    if (kind === "dirty") writeFileSync(join(cache, "skills", "fixture", "SKILL.md"), "owner work\n");
    if (kind === "diverged") commit(cache, "cache-only fixture work");
    if (kind === "pinned") git(cache, "checkout", "--quiet", "--detach", "HEAD");
    const before = git(cache, "rev-parse", "HEAD");
    const bytes = readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8");
    commit(repo, "new fixture bytes");
    const outcomes = (await indexAllSources([source], { explicitPull: true })) ?? [];
    expect(outcomes[0]?.status).toBe(kind === "diverged" ? "failed" : "skipped");
    expect(outcomes[0]?.reason.length).toBeGreaterThan(0);
    expect(git(cache, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toBe(bytes);
    if (kind === "dirty") expect(source.commitSha).toBeUndefined();
  });

  it("does not pull or deploy changed source bytes during a dry run", async () => {
    const { repo, source, cache } = fixture();
    const before = git(cache, "rev-parse", "HEAD");
    const bytes = readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8");
    commit(repo, "new fixture bytes");
    resetSessionCache();
    saveState({ ...defaultState(), sources: [source] });
    const state = JSON.stringify(loadState());
    await update({ skillName: "fixture", dryRun: true });
    expect(git(cache, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(cache, "skills", "fixture", "SKILL.md"), "utf-8")).toBe(bytes);
    expect(JSON.stringify(loadState())).toBe(state);
  });
});

describe("explicit pull bounded progress (#780)", () => {
  it("copies the accepted revision when another invocation refreshes its cache while an independent source is held", async () => {
    const first = fixture("receipt-x");
    const held = fixture("receipt-y");
    held.source.skillsInstalled = [];
    const previous = git(first.cache, "rev-parse", "HEAD");
    const accepted = commit(first.repo, "accepted invocation bytes");
    writeLock({
      locked: [
        {
          source: first.source.url,
          type: first.source.type,
          sha: previous,
          skills: ["fixture"],
          lockedAt: "2026-11-05",
        },
      ],
    });
    saveState({ ...defaultState(), sources: [first.source, held.source] });
    const gate = gatedGit();
    const updating = update({ skillName: "fixture" });
    let concurrent: Promise<unknown> | undefined;
    try {
      await gate.flush();
      const firstPull = gate.calls.find((call) => call.path === first.cache)!;
      gate.release(firstPull);
      await gate.flush();
      expect(git(first.cache, "rev-parse", "HEAD")).toBe(accepted);
      const newer = commit(first.repo, "newer concurrent bytes");
      concurrent = indexAllSources([{ ...first.source }], { explicitPull: true });
      await gate.flush();
      const earlySecondPull = gate.calls.find((call) => call.path === first.cache && !call.completed);
      if (earlySecondPull) {
        gate.release(earlySecondPull);
        await concurrent;
      }
      gate.release(gate.calls.find((call) => call.path === held.cache && !call.completed)!);
      await updating;
      if (!earlySecondPull) {
        await fixtureHandshake(() => gate.calls.some((call) => call.path === first.cache && !call.completed));
        gate.release(gate.calls.find((call) => call.path === first.cache && !call.completed)!);
        await concurrent;
      }
      expect(git(first.cache, "rev-parse", "HEAD")).toBe(newer);
      expect(loadState()?.sources?.find((source) => source.url === first.source.url)?.commitSha).toBe(accepted);
      expect(readLock().locked.find((entry) => entry.source === first.source.url)?.sha).toBe(accepted);
      const installed = join(homedir(), ".config", "agentbrew", "installed-skills", "fixture", "SKILL.md");
      expect(readFileSync(installed, "utf-8").trimEnd()).toBe(
        git(first.repo, "show", `${accepted}:skills/fixture/SKILL.md`),
      );
    } finally {
      await gate.drain(Promise.allSettled([updating, concurrent]));
      await Promise.all([updating, concurrent]);
    }
  });

  it("finishes an independent checkout while another is held, with bounded and duplicate-safe pulls", async () => {
    const fixtures = Array.from({ length: 10 }, (_, index) => fixture(`origin-${index}`));
    const sources = [...fixtures.map(({ source }) => source), { ...fixtures[0]!.source }, { ...fixtures[1]!.source }];
    const gate = gatedGit();
    const result = indexAllSources(sources, { explicitPull: true });
    try {
      await gate.flush();
      expect(gate.maxActive()).toBeGreaterThanOrEqual(2);
      expect(gate.maxActive()).toBeLessThanOrEqual(8);
      const held = gate.calls.find((call) => call.path === fixtures[0]!.cache)!;
      const independent = gate.calls.find((call) => call.path === fixtures[1]!.cache)!;
      gate.release(independent);
      await gate.flush();
      expect(fixtures[1]!.source.commitSha).toBe(git(fixtures[1]!.cache, "rev-parse", "HEAD"));
      expect(held.completed).toBe(false);
    } finally {
      await gate.drain();
      await result;
    }
    const outcomes = await result;
    expect(outcomes).toHaveLength(sources.length);
    expect(outcomes.every((outcome) => outcome.status === "unchanged" && outcome.sha)).toBe(true);
    expect(gate.calls).toHaveLength(fixtures.length);
    expect(gate.maxActive()).toBeLessThanOrEqual(8);
    expect(gate.maxSamePath()).toBe(1);
  }, 120_000);

  it("lets an independent fresh clone finish before a held clone", async () => {
    const first = fixture("clone-a");
    const second = fixture("clone-b");
    rmSync(first.cache, { recursive: true, force: true });
    rmSync(second.cache, { recursive: true, force: true });
    const gate = gatedGit();
    const result = indexAllSources([first.source, second.source], { explicitPull: true });
    try {
      await gate.flush();
      expect(gate.maxActive()).toBe(2);
      const independent = gate.calls.find((call) => call.path === second.cache)!;
      gate.release(independent);
      await gate.flush();
      expect(second.source.commitSha).toBe(git(second.cache, "rev-parse", "HEAD"));
      expect(gate.calls.find((call) => call.path === first.cache)?.completed).toBe(false);
    } finally {
      await gate.drain();
      await result;
    }
    expect((await result).every((outcome) => outcome.status === "refreshed")).toBe(true);
  });

  it("serializes one checkout across explicit invocations without sharing a freshness result", async () => {
    const { source } = fixture();
    const gate = gatedGit();
    const first = indexAllSources([source], { explicitPull: true });
    const second = indexAllSources([{ ...source }], { explicitPull: true });
    try {
      await gate.flush();
      expect(gate.calls).toHaveLength(1);
      gate.release(gate.calls[0]!);
      await fixtureHandshake(() => gate.calls.length >= 2);
      expect(gate.calls).toHaveLength(2);
      expect(gate.maxSamePath()).toBe(1);
    } finally {
      await gate.drain();
      await Promise.all([first, second]);
    }
    expect((await first)[0]?.sha).toBe((await second)[0]?.sha);
  });

  it("serializes different cache paths that alias one actual checkout", async () => {
    const { source, cache } = fixture();
    const alias = { ...source, url: `${source.url}/` };
    symlinkSync(cache, getSourceCacheDir(alias), "dir");
    const gate = gatedGit();
    const result = indexAllSources([source, alias], { explicitPull: true });
    try {
      await gate.flush();
      expect(gate.calls).toHaveLength(1);
      gate.release(gate.calls[0]!);
      await fixtureHandshake(() => gate.calls.length >= 2);
      expect(gate.calls).toHaveLength(2);
      expect(gate.maxSamePath()).toBe(1);
    } finally {
      await gate.drain();
      await result;
    }
    expect((await result).every((outcome) => outcome.status === "unchanged")).toBe(true);
  });

  it("does not reuse an accepted receipt for a conflicting source alias of the same cache path", async () => {
    const first = fixture("alias.a");
    // The normal fetch refuses the shared cache (#2023), so only the explicit pull sees this pair.
    const second = originRepo("alias:a");
    expect(getSourceCacheDir(second.source)).toBe(first.cache);
    const gate = gatedGit();
    const result = indexAllSources([first.source, second.source], { explicitPull: true });
    await gate.drain();
    const outcomes = await result;
    expect(outcomes[0]?.status).toBe("unchanged");
    expect(outcomes[1]?.status).toBe("failed");
    expect(outcomes[1]?.sha).toBeUndefined();
    expect(gate.maxSamePath()).toBeLessThanOrEqual(1);
  });
});

it("deploys healthy sources beside a retained source lease and retries after release (#1577)", async () => {
  const healthy = fixture("healthy");
  const retained = fixture("retained");
  const retainedSha = git(retained.cache, "rev-parse", "HEAD");
  retained.source.commitSha = retainedSha;
  const newer = commit(retained.repo, "retained upstream update");
  const lockEntry = (source: Source, sha: string, skills: string[]) => ({
    source: source.url,
    type: source.type,
    sha,
    skills,
    lockedAt: "2026-12-21",
  });
  saveState({
    ...defaultState(),
    sources: [retained.source, healthy.source],
    skillSourceDirs: [{ label: "retained", path: join(retained.cache, "skills") }],
  });
  writeLock({
    locked: [
      lockEntry(retained.source, retainedSha, []),
      lockEntry(healthy.source, git(healthy.cache, "rev-parse", "HEAD"), ["fixture"]),
    ],
  });
  const log = vi.spyOn(console, "log");
  const leaseId = createHash("sha256").update(sourceCheckoutKey(retained.cache)).digest("hex");
  const lease = join(homedir(), ".cache", "agentbrew", "source-checkout-leases", leaseId);
  const installed = join(homedir(), ".config", "agentbrew", "installed-skills", "fixture", "SKILL.md");
  const gate = gatedGit();
  let pending: ReturnType<typeof update> | undefined;
  try {
    let owner: string | undefined;
    for (const [index, label] of ["timeout", "retained", "released"].entries()) {
      if (label === "released") {
        // Model the first invocation exiting once all its fixture Git work is done.
        const ownerPath = join(lease, "owner");
        const record = JSON.parse(readFileSync(ownerPath, "utf8"));
        writeFileSync(ownerPath, JSON.stringify({ ...record, pid: 2_147_483_647 }));
        releaseStaleSourceCheckout(leaseId, retained.cache);
      }
      const start = gate.calls.length;
      const accepted = commit(healthy.repo, `healthy ${label}`);
      pending = update({ skillName: "fixture", only: "skills,hooks" });
      if (label === "timeout") {
        await fixtureHandshake(() => gate.calls.some((call) => call.path === retained.cache));
        const call = gate.calls.find((candidate) => candidate.path === retained.cache)!;
        call.completed = true;
        call.callback(Object.assign(new Error("fixture timeout"), { killed: true }), "", "");
      }
      await gate.drain(Promise.allSettled([pending]));
      await pending;
      expect(process.exitCode).toBeUndefined();
      expect(syncHooks).toHaveBeenCalledTimes(index + 1);
      expect(readFileSync(installed, "utf8")).toContain(`healthy ${label}`);
      expect(loadState()?.sources?.find((source) => source.url === healthy.source.url)?.commitSha).toBe(accepted);
      const saved = loadState()?.sources?.find((source) => source.url === retained.source.url);
      if (label === "released") expect(saved).not.toHaveProperty("skippedCheckoutId");
      else expect(saved).toHaveProperty("skippedCheckoutId", leaseId);
      const expectedRetainedSha = label === "released" ? newer : retainedSha;
      expect(loadState()?.sources?.find((source) => source.url === retained.source.url)?.commitSha).toBe(
        expectedRetainedSha,
      );
      expect(readLock().locked.find((entry) => entry.source === retained.source.url)?.sha).toBe(expectedRetainedSha);
      expect(readLock().locked.find((entry) => entry.source === healthy.source.url)?.sha).toBe(accepted);
      expect(git(retained.cache, "rev-parse", "HEAD")).toBe(expectedRetainedSha);
      if (label === "retained") {
        expect(gate.calls.slice(start).some((call) => call.path === retained.cache)).toBe(false);
        expect(readFileSync(join(lease, "owner"), "utf8")).toBe(owner);
      }
      if (label === "timeout") owner = readFileSync(join(lease, "owner"), "utf8");
    }
    expect(existsSync(lease)).toBe(false);
    const output = log.mock.calls.map(([line]) => String(line)).join("\n");
    expect(output).toContain("skipped: source checkout lease needs verification");
    expect(output).toContain(`checkout ID ${leaseId};`);
    expect(output).toContain(`checkout ${JSON.stringify(realpathSync.native(retained.cache))}`);
    expect(output).toContain("agentbrew catalog release-stale");
    expect(output).toMatch(/Update finished with skipped.*\n+Skipped source checkout IDs: .*source-lease-recovery\.md/);
  } finally {
    await gate.drain(pending ? Promise.allSettled([pending]) : undefined);
    rmSync(lease, { recursive: true, force: true });
    log.mockRestore();
  }
});

it("skips a source leased by a live process and keeps its owner record", async () => {
  const { source, cache } = fixture("live-owner");
  saveState({ ...defaultState(), sources: [source] });
  const leaseId = createHash("sha256").update(sourceCheckoutKey(cache)).digest("hex");
  const owner = join(homedir(), ".cache", "agentbrew", "source-checkout-leases", leaseId, "owner");
  const release = join(root, "release-live-owner");
  const child = productionChild(
    homedir(),
    `import { withSourceCheckoutLeases } from "./src/catalog/source-checkout-lease.ts";
    import { existsSync } from "node:fs";
    await withSourceCheckoutLeases([{path: ${JSON.stringify(cache)}}], async () => {
      console.log("FIXTURE_LIVE_OWNER_READY");
      while (!existsSync(${JSON.stringify(release)})) await new Promise(done => setTimeout(done, 20));
    });`,
  );
  try {
    await fixtureHandshake(() => child.done() || child.output().includes("FIXTURE_LIVE_OWNER_READY"));
    expect(child.done()).toBe(false);
    const record = readFileSync(owner, "utf-8");
    expect(JSON.parse(record).pid).not.toBe(process.pid);
    const log = vi.spyOn(console, "log");
    try {
      await update({ only: "hooks" });
      expect(log.mock.calls.map(([line]) => String(line)).join("\n")).toContain("Waiting for another refresh");
    } finally {
      log.mockRestore();
    }
    expect(process.exitCode).toBeUndefined();
    expect(loadState()?.sources?.[0]).toHaveProperty("skippedCheckoutId", leaseId);
    expect(readFileSync(owner, "utf-8")).toBe(record);
  } finally {
    writeFileSync(release, "release");
    await cleanupFixtureChildren([child]);
  }
});

describe("source cache name collision (#2023)", () => {
  it("refuses another source's cache on a normal fetch and keeps that checkout", () => {
    const first = fixture("skills.v2");
    const second = originRepo("skills_v2");
    expect(getSourceCacheDir(second.source)).toBe(first.cache);
    const head = git(first.cache, "rev-parse", "HEAD");
    expect(() => indexSource(second.source)).toThrow(/is not a checkout of .*remove one of the two sources/);
    expect(isSourceFailed(second.source.url)).toBe(true);
    expect(getSourceCachePath(second.source)).toBeUndefined();
    expect(git(first.cache, "config", "--get", "remote.origin.url")).toBe(first.source.url);
    expect(git(first.cache, "rev-parse", "HEAD")).toBe(head);
  });

  it("never prefetches another source's cache, and the owner still fetches", async () => {
    const first = fixture("skills.v2");
    const second = originRepo("skills_v2");
    resetSessionCache();
    vi.mocked(execFile).mockClear();
    await expect(indexAllSources([second.source])).rejects.toThrow(/is not a checkout of/);
    expect(vi.mocked(execFile).mock.calls.some((call) => (call[1] as string[]).includes("pull"))).toBe(false);
    resetSessionCache();
    await expect(indexAllSources([first.source])).resolves.toBeUndefined();
    expect(first.source.availableItems.map((item) => item.name)).toContain("fixture");
  });
});

describe("safe enum failure observation", () => {
  const marker = "synthetic-private-error-marker";
  const privateCode = "synthetic-unlisted-errno";

  const safeRecord = `${REFRESH_FAILURE_PREFIX}{"kind":"lease-refusal","errno":"OTHER"}`;
  const missingResultCases = [
    { name: "allowlisted failure", record: safeRecord, expected: "lease-refusal/OTHER" },
    { name: "missing record", record: "", expected: "unclassified" },
    { name: "malformed record", record: `${REFRESH_FAILURE_PREFIX}{${marker}`, expected: "unclassified" },
    { name: "null record", record: `${REFRESH_FAILURE_PREFIX}null`, expected: "unclassified" },
    {
      name: "unlisted errno",
      record: `${REFRESH_FAILURE_PREFIX}{"kind":"other","errno":"${privateCode}"}`,
      expected: "unclassified",
    },
    {
      name: "extra raw field",
      record: `${REFRESH_FAILURE_PREFIX}{"kind":"other","errno":"EACCES","path":"${marker}"}`,
      expected: "unclassified",
    },
    {
      name: "duplicate field",
      record: `${REFRESH_FAILURE_PREFIX}{"kind":"other","errno":"ENOENT","errno":"EACCES"}`,
      expected: "unclassified",
    },
    { name: "duplicate records", record: `${safeRecord}\n${safeRecord}`, expected: "unclassified" },
  ];

  it.each(missingResultCases)("keeps a missing result failed with $name", ({ record, expected }) => {
    const readResult = () => fixtureRecord({ code: 1, output: `${marker}\n${record}` }, REFRESH_RESULT_PREFIX);
    expect(readResult).toThrow(`refresh worker result absent (exit 1, failure ${expected})`);
    expect(readResult).not.toThrow(marker);
    expect(readResult).not.toThrow(privateCode);
  });

  it("leaves a present refresh result with the normal parser", () => {
    expect(fixtureRecord({ code: 0, output: `${REFRESH_RESULT_PREFIX}[]` }, REFRESH_RESULT_PREFIX)).toEqual([]);
  });

  const controls = [
    {
      name: "typed refusal",
      expression: `new SourceCheckoutLeaseRefusal(${JSON.stringify(marker)})`,
      expected: { kind: "lease-refusal", errno: "OTHER" },
    },
    {
      name: "filesystem error",
      expression: `Object.assign(new Error(${JSON.stringify(marker)}),{code:"ENOENT"})`,
      expected: { kind: "other", errno: "ENOENT" },
    },
    {
      name: "unexpected error",
      expression: `Object.assign(new Error(${JSON.stringify(marker)}),{code:${JSON.stringify(privateCode)}})`,
      expected: { kind: "other", errno: "OTHER" },
    },
  ];

  it.each(controls)("classifies $name without publishing raw error fields", async ({ name, expression, expected }) => {
    const home = join(root, "observation-child-home");
    mkdirSync(home, { mode: 0o700 });
    const child = productionChild(
      home,
      `import {SourceCheckoutLeaseRefusal} from "./src/catalog/source-checkout-lease.ts"; Promise.reject(${expression})${refreshFailureCatch()}`,
    );
    const result = await fixtureChildResult(child);
    const records = result.output.split("\n").filter((line) => line.startsWith(REFRESH_FAILURE_PREFIX));
    const successRecords = result.output.split("\n").filter((line) => line.startsWith(REFRESH_RESULT_PREFIX));
    expect(result.code).toBe(1);
    expect(result.output).not.toContain(marker);
    expect(result.output).not.toContain(privateCode);
    expect(successRecords).toHaveLength(0);
    console.log(
      "FIXTURE_FAILURE_OBSERVATION=" +
        JSON.stringify({
          control: name,
          exit: result.code,
          records: records.length,
          successRecords: successRecords.length,
        }),
    );
    expect(records).toHaveLength(1);
    const record = fixtureRecord<{ kind: string; errno: string }>(result, REFRESH_FAILURE_PREFIX);
    expect(Object.keys(record).sort()).toEqual(["errno", "kind"]);
    expect(record).toEqual(expected);
  });
});

describe("cross-process receipt-bound copy (#780)", () => {
  it("keeps copied bytes bound to the accepted revision across production updater processes", async () => {
    const home = join(root, "shared-child-home");
    mkdirSync(join(home, "templates"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "templates", "AGENTS.md"), "Fixture instructions.\n");
    const x = fixture("cross-x");
    const y = fixture("cross-y");
    y.source.skillsInstalled = [];
    const childCache = (source: Source) =>
      join(home, ".cache", "agentbrew", "sources", source.url.replace(/[^a-zA-Z0-9_-]/g, "_"));
    for (const item of [x, y]) {
      mkdirSync(dirname(childCache(item.source)), { recursive: true });
      git(root, "clone", "--quiet", item.source.url, childCache(item.source));
    }
    const previous = git(x.cache, "rev-parse", "HEAD");
    const accepted = commit(x.repo, "accepted cross-process bytes");
    commit(y.repo, "held cross-process bytes");
    const release = join(root, "release-y");
    const ready = join(root, "ready-y");
    writeFileSync(
      join(childCache(y.source), ".git", "hooks", "post-merge"),
      `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(ready)}, "ready");\nconst end = Date.now() + 30000;\nwhile (!fs.existsSync(${JSON.stringify(release)})) { if (Date.now() >= end) process.exit(73); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }\n`,
      { mode: 0o755 },
    );
    const initial = { ...defaultState(), sources: [x.source, y.source] };
    const lock = {
      locked: [
        { source: x.source.url, type: x.source.type, sha: previous, skills: ["fixture"], lockedAt: "2026-11-05" },
      ],
    };
    const a = productionChild(
      home,
      `import {update} from "./src/update.ts"; import {saveState,loadState} from "./src/state.ts"; import {writeLock,readLock} from "./src/lock.ts"; saveState(${JSON.stringify(initial)}); writeLock(${JSON.stringify(lock)}); update({skillName:"fixture"}).then(()=>console.log("FIXTURE_A_RESULT="+JSON.stringify({sources:loadState()?.sources,locked:readLock().locked}))).catch(()=>{console.error("fixture update failed");process.exitCode=1});`,
    );
    const children = [a];
    try {
      await fixtureHandshake(
        () => a.done() || (existsSync(ready) && a.output().includes(`${x.source.url} — refreshed:`)),
      );
      expect(a.done()).toBe(false);
      const newer = commit(x.repo, "newer cross-process bytes");
      const bCode = `import {indexAllSources} from "./src/catalog/index-source.ts"; import {SourceCheckoutLeaseRefusal} from "./src/catalog/source-checkout-lease.ts"; indexAllSources([${JSON.stringify(x.source)}],{explicitPull:true}).then(outcomes=>{console.log(${JSON.stringify(REFRESH_RESULT_PREFIX)}+JSON.stringify(outcomes));if(outcomes.some(o=>o.status==="failed"))process.exitCode=1})${refreshFailureCatch()}`;
      const b = productionChild(home, bCode);
      children.push(b);
      await fixtureHandshake(() => b.done() || b.output().includes(`Waiting for another refresh of ${x.source.url}`));
      writeFileSync(release, "release");
      const [aResult, bResult] = await Promise.all([fixtureChildResult(a), fixtureChildResult(b)]);
      expect(aResult.code).toBe(0);
      const aRecord = fixtureRecord<{ sources: Source[]; locked: { source: string; sha: string }[] }>(
        aResult,
        "FIXTURE_A_RESULT=",
      );
      const bRecord = fixtureRecord<{ status: string; reason: string; sha?: string }[]>(bResult, REFRESH_RESULT_PREFIX);
      if (bResult.code !== 0) {
        expect(bResult.code).toBe(1);
        expect(bRecord.every((outcome) => outcome.sha === undefined)).toBe(true);
        expect(bRecord.some((outcome) => /busy|another.*refresh|lease/i.test(outcome.reason))).toBe(true);
        const retry = productionChild(home, bCode);
        children.push(retry);
        const retryResult = await fixtureChildResult(retry);
        expect(retryResult.code).toBe(0);
        expect(fixtureRecord<{ sha?: string }[]>(retryResult, REFRESH_RESULT_PREFIX)[0]?.sha).toBe(newer);
      } else expect(bRecord[0]?.sha).toBe(newer);
      expect(git(childCache(x.source), "rev-parse", "HEAD")).toBe(newer);
      expect(aRecord.sources.find((source) => source.url === x.source.url)?.commitSha).toBe(accepted);
      expect(aRecord.locked.find((entry) => entry.source === x.source.url)?.sha).toBe(accepted);
      const installed = join(home, ".config", "agentbrew", "installed-skills", "fixture", "SKILL.md");
      expect(readFileSync(installed, "utf-8").trimEnd()).toBe(
        git(x.repo, "show", `${accepted}:skills/fixture/SKILL.md`),
      );
    } finally {
      writeFileSync(release, "release");
      await cleanupFixtureChildren(children);
    }
  }, 150_000);
});

describe("mixed source lease acquisition order (#780)", () => {
  it("keeps an existing filesystem owner progressing when an outside-context index waiter arrives first", async () => {
    const { source, cache } = fixture();
    const gate = gatedGit();
    let startWaiter: () => void = () => {};
    const trigger = new Promise<void>((ready) => {
      startWaiter = ready;
    });
    let waiterFinished = false;
    const waiter = trigger.then(() => indexAllSources([{ ...source }], { explicitPull: true }));
    waiter.then(
      () => {
        waiterFinished = true;
      },
      () => {
        waiterFinished = true;
      },
    );
    const owner = withSourceCheckoutLeases([{ path: cache, source: source.url }], async () => {
      startWaiter();
      await gate.flush();
      const indexing = indexAllSources([source], { explicitPull: true });
      try {
        await fixtureHandshake(() => gate.calls.length > 0 || waiterFinished);
        expect(waiterFinished).toBe(false);
        gate.release(gate.calls[0]!);
        await indexing;
      } finally {
        await gate.drain(Promise.allSettled([indexing]));
      }
    });
    try {
      await owner;
    } finally {
      startWaiter();
      await gate.drain(Promise.allSettled([owner, waiter]));
    }
    expect((await waiter)[0]?.sha).toBe(git(cache, "rev-parse", "HEAD"));
  });

  it("surfaces a typed busy refusal from the ordinary source-path API", async () => {
    const { source, cache } = fixture();
    let attempt: () => void = () => {};
    const trigger = new Promise<void>((ready) => {
      attempt = ready;
    });
    const reading = trigger.then(() => getSourceCachePath(source));
    await withSourceCheckoutLeases([{ path: cache }], async () => {
      attempt();
      await expect(reading).rejects.toBeInstanceOf(SourceCheckoutLeaseRefusal);
    });
  });
});
