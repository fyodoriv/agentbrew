import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../core/launchctl.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/launchctl.js")>()),
  launchdTargetsThisHome: () => true,
  spawnProbe: vi.fn((command: string, args: string[]) =>
    command === "/usr/bin/curl"
      ? {
          status: 0,
          stdout: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-06-18", serverInfo: { name: "memory" } },
          }),
        }
      : fakePlutil(args),
  ),
  probeLaunchctl: vi.fn((args: string[]) => ({ status: args[0] === "getenv" ? 0 : 113, stdout: "" })),
  runLaunchctl: vi.fn((args: string[]) => {
    if (args[0] === "print") throw new Error("fixture job not loaded");
    return "";
  }),
}));

import { ProbeTimeoutError, probeLaunchctl, runLaunchctl, spawnProbe } from "../core/launchctl.js";
import { resolveAgentBrewCliJsPath, resolveSchedulerNode } from "../sync/scheduler-paths.js";
import { fakePlutil, parsePlistXml } from "../test-utils/fake-plutil.js";
import * as backup from "./backup.js";
import { MEMORY_PINNED_SPEC, MEMORY_STDIO_SPEC, MEMORY_UVX_ARGS, memoryUvCacheDir } from "./constants.js";
import * as guard from "./db-guard.js";
import { enableMemory } from "./enable.js";
import * as invoke from "./invoke.js";
import {
  buildMaintainPlist,
  buildMemoryDaemonPlist,
  installMemoryLaunchAgents,
  MEMORY_AGENT_LABEL,
  MEMORY_MAINTAIN_LABEL,
  memoryDaemonPath,
  newestPreUpgradeRestore,
  type ProcessWait,
  rollbackMemoryDaemonUpgrade,
  uninstallMemoryLaunchAgents,
  upgradeMemoryLaunchAgents,
} from "./launchagent.js";
import {
  defaultMemoryBackupsDir,
  defaultMemoryDbPath,
  legacyMemoryDbLockPath,
  memoryDbLockPath,
  memoryDisableReceiptPath,
  memoryLaunchAgentLogDir,
} from "./paths.js";
import { prepareMemoryForMcpSync } from "./sync-hooks.js";

const plist = join(homedir(), "Library/LaunchAgents", `${MEMORY_AGENT_LABEL}.plist`);

// The job logic is the same on every platform: launchctl and plutil are fakes here.
const platform = process.platform;
beforeAll(() => void Object.defineProperty(process, "platform", { value: "darwin" }));
afterAll(() => void Object.defineProperty(process, "platform", { value: platform }));

/** A launchd that remembers which labels are loaded. */
function fakeLaunchd(...initial: string[]): void {
  const loaded = new Set(initial);
  vi.mocked(runLaunchctl).mockImplementation((args) => {
    const [verb, target = ""] = args;
    const label = basename(target).replace(/\.plist$/u, "");
    if (verb === "print" && !loaded.has(label)) throw new Error("not loaded");
    if (verb === "load") loaded.add(label);
    if (verb === "unload") loaded.delete(label);
    return "";
  });
}

/** The lock is a link to a process number, not to a file. existsSync follows it and always says no. */
function lockIsHeld(): boolean {
  return lstatSync(memoryDbLockPath(), { throwIfNoEntry: false }) !== undefined;
}

afterEach(() => {
  rmSync(plist, { force: true });
  rmSync(defaultMemoryDbPath(), { force: true });
  rmSync(defaultMemoryBackupsDir(), { recursive: true, force: true });
  rmSync(memoryDisableReceiptPath(), { force: true });
  rmSync(memoryDbLockPath(), { force: true });
  guard.clearMemoryUpgrade();
  rmSync(join(homedir(), ".env"), { force: true });
  rmSync(join(homedir(), ".mcp-memory", ".env"), { force: true });
  vi.restoreAllMocks();
  vi.mocked(runLaunchctl).mockReset();
  vi.mocked(probeLaunchctl).mockImplementation((args) => ({ status: args[0] === "getenv" ? 0 : 113, stdout: "" }));
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function loadedJobOutput(plist: string, extraEnvironment = "", extraArgs = "", inherited = ""): string {
  const args = [
    "/fixture/uvx",
    ...MEMORY_UVX_ARGS,
    "server",
    "--streamable-http",
    "--sse-host",
    "127.0.0.1",
    "--sse-port",
    "18765",
  ];
  const saved = parsePlistXml(readFileSync(plist, "utf8")) as { EnvironmentVariables: Record<string, string> };
  const env = Object.entries(saved.EnvironmentVariables as Record<string, string>)
    .map(([key, value]) => `\t\t${key} => ${value}\n`)
    .join("");
  return `\tpath = ${plist}\n\tprogram = /fixture/uvx\n\tworking directory = ${homedir()}\n\tstdout path = ${memoryLaunchAgentLogDir()}/mcp-memory.out.log\n\tstderr path = ${memoryLaunchAgentLogDir()}/mcp-memory.err.log\n\tminimum runtime = 10\n\tproperties = keepalive | runatload | inferred program\n\targuments = {\n${args.map((arg) => `\t\t${arg}\n`).join("")}${extraArgs}\t}\n\tenvironment = {\n${env}${extraEnvironment}\t}\n\tinherited environment = {\n${inherited}\t}\n\tdefault environment = {\n\t}\n`;
}

it.runIf(platform === "darwin")("reads a built plist the same way as the real plutil", () => {
  const built = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/a&b/uvx");
  const real = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], {
    input: built,
    encoding: "utf8",
  });
  expect(parsePlistXml(built)).toEqual(JSON.parse(real));
});

// Runs on every platform, so Linux CI catches a path that macOS cannot read.
it("escapes every path in both job files", () => {
  const home = "/fixture/a&b<c";
  for (const built of [
    buildMemoryDaemonPlist(home, `${home}/logs`, `${home}/uvx`),
    buildMaintainPlist(home, `${home}/bin`, `${home}/logs`),
  ]) {
    expect(built).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
    expect(built).not.toContain("b<c");
    expect(parsePlistXml(built)).toMatchObject({ EnvironmentVariables: { HOME: home } });
  }
});

describe("memory daemon upgrade guard", () => {
  const savedLauncher = (node: string, cli: string) =>
    buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx", undefined, true)
      .replace(`<string>${resolveSchedulerNode()}</string>`, `<string>${node}</string>`)
      .replace(`<string>${resolveAgentBrewCliJsPath()}</string>`, `<string>${cli}</string>`);
  const loadedLauncherOutput = () => {
    const saved = parsePlistXml(readFileSync(plist, "utf8")) as { ProgramArguments: string[] };
    const [program = ""] = saved.ProgramArguments;
    return loadedJobOutput(plist)
      .replace(/\targuments = \{\n[\s\S]*?\t\}\n/u, () => {
        return `\targuments = {\n${saved.ProgramArguments.map((arg) => `\t\t${arg}\n`).join("")}\t}\n`;
      })
      .replace("\tprogram = /fixture/uvx", `\tprogram = ${program}`);
  };

  it("rewrites its own job after Node and agentbrew moved (#3062)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, savedLauncher("/fixture/old-node/bin/node", "/fixture/old-install/dist/cli.js"));
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedLauncherOutput() });
    fakeLaunchd(MEMORY_AGENT_LABEL);
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true, daemonRestarted: true });
    const rewritten = parsePlistXml(readFileSync(plist, "utf8")) as { ProgramArguments: string[] };
    expect(rewritten.ProgramArguments.slice(0, 2)).toEqual([resolveSchedulerNode(), resolveAgentBrewCliJsPath()]);
  });

  it.each([
    ["/fixture/bin/wrapper", "/fixture/old-install/dist/cli.js"],
    ["/fixture/old-node/bin/node", "/fixture/other-tool/run.js"],
    ["node", "/fixture/old-install/dist/cli.js"],
  ])("refuses a launcher it did not write: %s %s", (node, cli) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const foreign = savedLauncher(node, cli);
    writeFileSync(plist, foreign);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedLauncherOutput() });
    expect(installMemoryLaunchAgents()).toMatchObject({
      installed: false,
      reason: "memory upgrade refused: the launcher program differs",
    });
    expect(readFileSync(plist, "utf-8")).toBe(foreign);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });

  it("leaves an existing 11.7 daemon untouched until the controlled upgrade", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const previousSpec = "mcp-memory-service[sqlite]==11.7.0";
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx").replace(
      MEMORY_PINNED_SPEC,
      previousSpec,
    );
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replace(MEMORY_PINNED_SPEC, previousSpec),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("leaves a managed job without the tokenizer pin untouched", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx").replace(
      / {4}<string>--with<\/string>\n {4}<string>tokenizers==[^<]+<\/string>\n/u,
      "",
    );
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replace(/\t\t--with\n\t\ttokenizers==[^\n]+\n/u, ""),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("does not replace a matching-pin job launched by a different executable", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/wrapper");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replaceAll("/fixture/uvx", "/fixture/wrapper"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("treats the configured uvx path as trusted", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/custom/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/custom/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replaceAll("/fixture/uvx", "/fixture/custom/uvx"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
  });
  it("does not rewrite a job with unsupported launch settings", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx").replace(
      "</dict>\n</plist>",
      "<key>RootDirectory</key><string>/fixture/other</string></dict>\n</plist>",
    );
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedJobOutput(plist) });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("does not rewrite a job with different loaded launch settings", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replace("minimum runtime = 10", "minimum runtime = 30"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("does not rewrite a loaded job with a custom root directory", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: `${loadedJobOutput(plist)}\troot directory = /fixture/other\n`,
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("does not rewrite a loaded job with a different PATH", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist, "\t\tPATH => /fixture/custom\n"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
  });
  it("preserves a saved PATH that matches the running job", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const path = memoryDaemonPath(homedir(), "/fixture/uvx");
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx").replace(
      `<string>${path}</string>`,
      `<string>${path}:/fixture/extra</string>`,
    );
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedJobOutput(plist) });
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print" && !args[1]?.endsWith(MEMORY_AGENT_LABEL)) throw new Error("not loaded");
      return "";
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl).mock.calls.filter(([args]) => args[0] === "unload" && args[1] === plist)).toEqual(
      [],
    );
  });
  it("does not restart a semantically identical job because of plist formatting", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx").replace(
      "<key>Label</key>",
      "\n  <key>Label</key>",
    );
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedJobOutput(plist) });
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print" && !args[1]?.endsWith(MEMORY_AGENT_LABEL)) throw new Error("not loaded");
      return "";
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true, daemonRestarted: false });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl).mock.calls.filter(([args]) => args[0] === "unload" && args[1] === plist)).toEqual(
      [],
    );
  });
  it.each([
    ["minimum runtime = 10", "minimum runtime = 30", "minimum runtime differs from the saved plist"],
    ["properties = keepalive | ", "properties = ", "properties (keepalive) differs from the saved plist"],
    ["program = /fixture/uvx", "program = /fixture/other", "program differs from the saved plist"],
  ])("names the field that blocked the job: %s", (from, to, detail) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedJobOutput(plist).replace(from, to) });
    const result = installMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(result.reason).toContain(detail);
    expect(result.reason).toContain("launchctl print");
  });
  it("accepts the launch constraint properties newer macOS adds to a running job (#2453)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist).replace(
        "properties = keepalive | runatload | inferred program",
        "properties = keepalive | runatload | inferred program | managed LWCR | has LWCR",
      ),
    });
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print" && !args[1]?.endsWith(MEMORY_AGENT_LABEL)) throw new Error("not loaded");
      return "";
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true, daemonRestarted: false });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(vi.mocked(runLaunchctl).mock.calls.filter(([args]) => args[0] === "unload" && args[1] === plist)).toEqual(
      [],
    );
  });
  it.each([
    ["changed", "mcp-memory-service[sqlite]==0.0.1"],
    ["unknown", "unknown-package"],
  ])("does not replace or start an existing job with a %s pin", (_label, oldSpec) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const oldPlist = buildMemoryDaemonPlist(homedir(), "/fixture/logs", "/fixture/uvx").replace(
      MEMORY_PINNED_SPEC,
      oldSpec,
    );
    writeFileSync(plist, oldPlist);

    const result = installMemoryLaunchAgents();

    expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(oldPlist);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not restart an unchecked old job when the launcher cannot be resolved", async () => {
    vi.spyOn(invoke, "resolveUvxBin").mockReturnValue(undefined);
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const oldPlist = buildMemoryDaemonPlist(homedir(), "/fixture/logs", "/fixture/uvx").replace(
      MEMORY_PINNED_SPEC,
      "mcp-memory-service[sqlite]==0.0.1",
    );
    writeFileSync(plist, oldPlist);
    const kickstart = vi.fn();
    await expect(
      prepareMemoryForMcpSync(
        { agents: [], catalogVersion: "0.3.0", memory: { enabled: true } },
        {
          launchAgentSupported: () => true,
          initializeHealthy: async () => false,
          waitUntilHealthy: async () => true,
          kickstart,
        },
      ),
    ).rejects.toThrow("uvx not found");
    expect(kickstart).not.toHaveBeenCalled();
    expect(readFileSync(plist, "utf-8")).toBe(oldPlist);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it.each([
    [
      "custom database",
      (value: string) =>
        value.replace(
          "<key>EnvironmentVariables</key>\n  <dict>",
          "<key>EnvironmentVariables</key>\n  <dict>\n    <key>MCP_MEMORY_SQLITE_PATH</key>\n    <string>/fixture/custom.db</string>",
        ),
    ],
    [
      "foreign working directory",
      (value: string) =>
        value.replace(
          `<key>WorkingDirectory</key>\n  <string>${homedir()}</string>`,
          "<key>WorkingDirectory</key>\n  <string>/fixture/other</string>",
        ),
    ],
  ])("does not reconcile a same-pin job with %s", (_label, mutate) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = mutate(buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    writeFileSync(plist, old);
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not reconcile a same-pin job loaded from a foreign home", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: `\tpath = /fixture/foreign.plist\n\tworking directory = /fixture/foreign\n\targuments = {\n\t\t--from\n\t\t${MEMORY_PINNED_SPEC}\n\t}\n\tenvironment = {\n\t\tHOME => /fixture/foreign\n\t}\n`,
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("allows an existing job pinned to the same version to be reconciled", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
    expect(vi.mocked(runLaunchctl).mock.calls.some(([args]) => args[0] === "load")).toBe(true);
  });

  it("allows a fresh install when no job exists", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
    expect(vi.mocked(runLaunchctl).mock.calls.some(([args]) => args[0] === "load")).toBe(true);
  });

  it("keeps the launchctl error text and the clearing command when the daemon load fails (#2015)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print") throw new Error("fixture job not loaded");
      if (args[0] === "load" && args[1] === plist) {
        throw Object.assign(new Error("Command failed: launchctl load"), {
          stderr: "Load failed: 5: Input/output error\n",
        });
      }
      return "";
    });

    expect(installMemoryLaunchAgents()).toMatchObject({
      installed: true,
      daemonLoaded: false,
      daemonLoadError: "Load failed: 5: Input/output error",
      daemonEnableCommand: expect.stringMatching(new RegExp(`^launchctl enable gui/\\d+/${MEMORY_AGENT_LABEL}$`)),
    });
  });

  it("reports a daemon job that never appears after a clean load (#2015)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");

    expect(installMemoryLaunchAgents()).toMatchObject({
      installed: true,
      daemonLoaded: false,
      daemonLoadError: expect.stringContaining(`${MEMORY_AGENT_LABEL} did not appear`),
    });
  });

  it("omits load failure fields when the daemon loads", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.mocked(runLaunchctl).mockImplementation((args) => {
      if (args[0] === "print" && !args[1]?.endsWith(MEMORY_AGENT_LABEL)) throw new Error("not loaded");
      return "";
    });

    const result = installMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: true, daemonLoaded: true });
    expect(result).not.toHaveProperty("daemonLoadError");
    expect(result).not.toHaveProperty("daemonEnableCommand");
  });

  it("does not start a new job against a pre-existing default database", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    const db = defaultMemoryDbPath();
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(db, "synthetic existing database");

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("names the command that clears the block for an existing database", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(defaultMemoryDbPath(), "synthetic existing database");

    expect(installMemoryLaunchAgents().reason).toContain("agentbrew memory upgrade");
  });

  it("re-enables after disable and keeps the existing database", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(defaultMemoryDbPath(), "synthetic existing database");

    guard.recordMemoryUpgrade(homedir());
    uninstallMemoryLaunchAgents();
    expect(existsSync(plist)).toBe(false);
    expect(guard.memoryUpgradeRecorded()).toBe(true);

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
    expect(readFileSync(defaultMemoryDbPath(), "utf-8")).toBe("synthetic existing database");
    expect(existsSync(plist)).toBe(true);
    expect(existsSync(memoryDisableReceiptPath())).toBe(false);
  });

  it.each([undefined, MEMORY_STDIO_SPEC])("requires the explicit upgrade when re-enabling receipt pin %s", (pin) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    const db = defaultMemoryDbPath();
    const receipt = memoryDisableReceiptPath();
    mkdirSync(dirname(db), { recursive: true });
    execFileSync("sqlite3", [db, "CREATE TABLE memories (deleted_at TEXT); INSERT INTO memories VALUES (NULL);"]);
    const before = readFileSync(db);
    mkdirSync(dirname(receipt), { recursive: true });
    writeFileSync(receipt, JSON.stringify({ dbPath: db, pin }));
    const state = { agents: [], memory: { enabled: false }, catalogVersion: "0.3.0" };

    expect(enableMemory(state)).toMatchObject({
      enabled: false,
      launchAgent: {
        installed: false,
        upgradeBlocked: true,
        reason: guard.MEMORY_UPGRADE_REQUIRED,
      },
    });
    expect(existsSync(plist)).toBe(false);
    expect(existsSync(receipt)).toBe(true);
    expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();

    backup.writeMemoryBackup(db, defaultMemoryBackupsDir());
    expect(enableMemory(state).launchAgent.reason).toBe(guard.MEMORY_UPGRADE_REQUIRED);
    vi.spyOn(invoke, "fillMemoryUvCache").mockReturnValue(true);
    fakeLaunchd();
    const result = upgradeMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: true, upgradeBackup: `${result.upgradeDbBackup}.plist` });
    expect(guard.memoryUpgradeRecorded()).toBe(true);
    expect(existsSync(receipt)).toBe(false);
    expect(readFileSync(db)).toEqual(before);
  });

  it("does not trust a disable of a job agentbrew did not verify", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/wrapper"));
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(defaultMemoryDbPath(), "synthetic existing database");

    uninstallMemoryLaunchAgents();

    expect(existsSync(memoryDisableReceiptPath())).toBe(false);
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
  });

  it("upgrades an unowned database only through the explicit entry", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    const db = defaultMemoryDbPath();
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    execFileSync("sqlite3", [db, "CREATE TABLE memories (deleted_at TEXT); INSERT INTO memories VALUES (NULL);"]);
    const before = readFileSync(db);

    expect(installMemoryLaunchAgents({ adoptExisting: true }).reason).toBe(guard.MEMORY_UPGRADE_REQUIRED);
    vi.spyOn(invoke, "fillMemoryUvCache").mockReturnValue(true);
    fakeLaunchd();
    expect(upgradeMemoryLaunchAgents()).toMatchObject({ installed: true });
    expect(readFileSync(db)).toEqual(before);
    expect(readdirSync(defaultMemoryBackupsDir()).filter((name) => name.endsWith(".sqlite"))).toHaveLength(1);
  });

  it("does not adopt a database whose backup cannot be verified", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(defaultMemoryDbPath(), "synthetic existing database");

    expect(installMemoryLaunchAgents({ adoptExisting: true })).toMatchObject({
      installed: false,
      upgradeBlocked: true,
    });
    expect(readFileSync(defaultMemoryDbPath(), "utf-8")).toBe("synthetic existing database");
    expect(existsSync(plist)).toBe(false);
  });

  it("does not adopt a database when launchd has a custom path", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/Application Support/mcp-memory"), { recursive: true });
    writeFileSync(defaultMemoryDbPath(), "synthetic existing database");
    vi.mocked(probeLaunchctl).mockImplementation((args) =>
      args[0] === "getenv" ? { status: 0, stdout: "/fixture/custom-memory.db\n" } : { status: 113, stdout: "" },
    );

    expect(installMemoryLaunchAgents({ adoptExisting: true })).toMatchObject({ upgradeBlocked: true });
    expect(existsSync(defaultMemoryBackupsDir())).toBe(false);
  });

  it("does not guess the database when an upstream working-directory dotenv exists", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    writeFileSync(join(homedir(), ".env"), "SYNTHETIC=1\n");

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not guess the database when launchd has a custom path", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.mocked(probeLaunchctl).mockImplementation((args) =>
      args[0] === "getenv" ? { status: 0, stdout: "/fixture/custom-memory.db\n" } : { status: 113, stdout: "" },
    );
    try {
      expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(
        vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
      ).toEqual([]);
    } finally {
      vi.mocked(probeLaunchctl).mockImplementation((args) => ({ status: args[0] === "getenv" ? 0 : 113, stdout: "" }));
    }
  });

  it("names a launchctl timeout instead of the protected-backup checks", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.mocked(probeLaunchctl).mockImplementationOnce(() => {
      throw new ProbeTimeoutError("launchctl", 15_000);
    });
    const result = installMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(result.reason).toMatch(/^launchctl timed out after 15 s; /);
    expect(result.reason).not.toContain("protected backup");
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not start a new job when launchd environment cannot be checked", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.mocked(probeLaunchctl).mockReturnValueOnce(undefined);
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("blocks a job whose installed pin cannot be read", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    mkdirSync(plist);
    try {
      expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(
        vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
      ).toEqual([]);
    } finally {
      rmSync(plist, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "different running pin",
      { status: 0, stdout: "\targuments = {\n\t\t--from\n\t\tmcp-memory-service[sqlite]==0.0.1\n\t}\n" },
    ],
    ["unknown running pin", { status: 0, stdout: "\targuments = {\n\t\tunknown\n\t}\n" }],
    ["failed launchd probe", undefined],
  ])("does not restart when the %s cannot be trusted", (_label, probe) => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    vi.mocked(probeLaunchctl).mockReturnValueOnce(probe);

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not reconcile a loaded same-pin job with a custom database environment", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist, "\t\tMCP_MEMORY_SQLITE_PATH => /fixture/custom.db\n"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not reconcile a loaded job with additional arguments", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist, "", "\t\t--extra\n"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
  });

  it("does not reconcile a job with an inherited custom database", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist, "", "", "\t\tMCP_MEMORY_SQLITE_PATH => /fixture/custom.db\n"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
  });

  it("does not reconcile a job with an explicit XDG data directory", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist, "\t\tXDG_DATA_HOME => /fixture/other\n"),
    });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
  });

  it("does not load a stopped job with a custom launchd database path", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockImplementation((args) => ({
      status: args[0] === "getenv" ? 0 : 113,
      stdout: args[1] === "MCP_MEMORY_SQLITE_PATH" ? "/fixture/custom.db" : "",
    }));
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not restart a loaded job after launchd gains a custom database path", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    vi.mocked(probeLaunchctl).mockImplementation((args) =>
      args[0] === "print"
        ? { status: 0, stdout: loadedJobOutput(plist) }
        : { status: 0, stdout: args[1] === "MCP_MEMORY_SQLITE_PATH" ? "/fixture/custom.db" : "" },
    );
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("does not reconcile an existing job when an upstream dotenv file exists", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    const old = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, old);
    writeFileSync(join(homedir(), ".env"), "MCP_MEMORY_SQLITE_PATH=/fixture/custom.db\n");
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(readFileSync(plist, "utf-8")).toBe(old);
    expect(
      vi.mocked(runLaunchctl).mock.calls.filter(([args]) => ["load", "unload", "kickstart"].includes(args[0])),
    ).toEqual([]);
  });

  it("keeps a verified loaded job untouched when an upstream dotenv file exists (#2369)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    mkdirSync(join(homedir(), ".mcp-memory"), { recursive: true });
    const current = buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx");
    writeFileSync(plist, current);
    writeFileSync(join(homedir(), ".mcp-memory", ".env"), "MCP_MEMORY_SQLITE_PATH=/fixture/custom.db\n");
    vi.mocked(probeLaunchctl).mockImplementation((args) =>
      args[0] === "print" ? { status: 0, stdout: loadedJobOutput(plist) } : { status: 0, stdout: "" },
    );
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true, daemonRestarted: false });
    expect(readFileSync(plist, "utf-8")).toBe(current);
  });

  it("names the dotenv file and the next step, never its contents (#2369)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    mkdirSync(join(homedir(), ".mcp-memory"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    writeFileSync(join(homedir(), ".mcp-memory", ".env"), "MCP_MEMORY_SQLITE_PATH=/fixture/secret-path.db\n");
    const result = installMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(result.reason).toContain("~/.mcp-memory/.env");
    expect(result.reason).toContain("agentbrew memory doctor");
    expect(result.reason).not.toContain("secret-path");
  });

  it("permits a loaded job whose pin matches the installed file", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    vi.mocked(probeLaunchctl).mockReturnValueOnce({
      status: 0,
      stdout: loadedJobOutput(plist),
    });

    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
  });

  it("ignores the caller's shell variables for a loaded job and for a fresh install (#2465)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    vi.stubEnv("VIRTUAL_ENV", "/fixture/caller-venv");
    vi.stubEnv("PYTHONPATH", "/fixture/caller-py");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    vi.mocked(probeLaunchctl).mockReturnValueOnce({ status: 0, stdout: loadedJobOutput(plist) });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });

    rmSync(plist, { force: true });
    expect(installMemoryLaunchAgents()).toMatchObject({ installed: true });
  });

  it("blocks a loaded job when launchd sets VIRTUAL_ENV and names the variable (#2465)", () => {
    vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
    mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
    writeFileSync(plist, buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx"));
    vi.mocked(probeLaunchctl).mockImplementation((args) =>
      args[0] === "getenv"
        ? { status: 0, stdout: args[1] === "VIRTUAL_ENV" ? "/fixture/launchd-venv\n" : "" }
        : { status: 0, stdout: loadedJobOutput(plist) },
    );

    const result = installMemoryLaunchAgents();
    expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
    expect(result.reason).toContain("launchctl unsetenv VIRTUAL_ENV");
    expect(result.reason).not.toContain("/fixture/launchd-venv");
  });

  describe("older agentbrew job (#2458)", () => {
    // The job an agentbrew from before #2401 wrote: no tokenizers pin, no MCP_BOOTSTRAP_MAX_TOKENS.
    const current = (guarded = false) =>
      buildMemoryDaemonPlist(homedir(), memoryLaunchAgentLogDir(), "/fixture/uvx", undefined, guarded);
    const older = () =>
      current()
        .replace(MEMORY_PINNED_SPEC, MEMORY_STDIO_SPEC)
        .replace(/ {4}<string>--with<\/string>\n {4}<string>tokenizers==[^<]+<\/string>\n/u, "")
        .replace(/ {4}<key>MCP_BOOTSTRAP_MAX_TOKENS<\/key>\n {4}<string>[^<]*<\/string>\n/u, "");

    function installOlderJob(withBackup: boolean): string {
      vi.stubEnv("AGENTBREW_UVX_BIN", "/fixture/uvx");
      vi.spyOn(invoke, "fillMemoryUvCache").mockReturnValue(true);
      mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
      const old = older();
      expect(old).not.toBe(current(true));
      writeFileSync(plist, old);
      // The loaded job has the older environment too: it lacks MCP_BOOTSTRAP_MAX_TOKENS.
      expect(loadedJobOutput(plist)).not.toContain("MCP_BOOTSTRAP_MAX_TOKENS");
      vi.mocked(probeLaunchctl).mockImplementation((args) =>
        args[0] === "print"
          ? {
              status: 0,
              stdout: loadedJobOutput(plist)
                .replace(MEMORY_PINNED_SPEC, MEMORY_STDIO_SPEC)
                .replace(/\t\t--with\n\t\ttokenizers==[^\n]+\n/u, ""),
            }
          : { status: 0, stdout: "" },
      );
      fakeLaunchd(MEMORY_AGENT_LABEL);
      mkdirSync(dirname(defaultMemoryDbPath()), { recursive: true });
      execFileSync("sqlite3", [
        defaultMemoryDbPath(),
        "CREATE TABLE memories (deleted_at TEXT); INSERT INTO memories VALUES (NULL);",
      ]);
      if (withBackup) {
        mkdirSync(defaultMemoryBackupsDir(), { recursive: true });
        execFileSync("sqlite3", [
          join(defaultMemoryBackupsDir(), "agentbrew-memory_fixture.db"),
          "CREATE TABLE memories (deleted_at TEXT); INSERT INTO memories VALUES (NULL);",
        ]);
      }
      return old;
    }

    it("rewrites the plist and restarts the job after a fresh verified backup, keeping a copy of the old plist", () => {
      const old = installOlderJob(true);

      const result = upgradeMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: true, daemonRestarted: true, daemonLoaded: true });
      expect(readFileSync(plist, "utf-8")).toBe(current(true));
      expect(readFileSync(result.upgradeBackup as string, "utf-8")).toBe(old);
      expect(vi.mocked(runLaunchctl).mock.calls.some(([args]) => args[0] === "load")).toBe(true);
    });

    it("keeps the old service when the new uv cache cannot be filled", () => {
      const old = installOlderJob(true);
      vi.mocked(invoke.fillMemoryUvCache).mockReturnValue(false);

      const result = upgradeMemoryLaunchAgents();

      expect(invoke.fillMemoryUvCache).toHaveBeenCalledWith("/fixture/uvx", memoryUvCacheDir(homedir()));
      expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(result.reason).toContain("needs the network once");
      expect(result.reason).toContain("agentbrew memory upgrade");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
    });

    it("leaves the plist alone when the caller does not opt in to the upgrade", () => {
      const old = installOlderJob(true);

      const result = installMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(result.reason).toContain("agentbrew memory upgrade");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
    });

    const OLD_PIN = "mcp-memory-service[sqlite]==11.7.0";

    /** The job an 11.7.0 install runs: the given pin, no tokenizers pin. */
    function installPinnedJob(pin: string, withBackup: boolean): string {
      installOlderJob(withBackup);
      const old = older().replace(MEMORY_STDIO_SPEC, pin);
      writeFileSync(plist, old);
      vi.mocked(probeLaunchctl).mockImplementation((args) => {
        if (args[0] !== "print") return { status: 0, stdout: "" };
        const loaded = loadedJobOutput(plist).replace(/\t\t--with\n\t\ttokenizers==[^\n]+\n/u, "");
        return { status: 0, stdout: loaded.replace(MEMORY_PINNED_SPEC, pin) };
      });
      return old;
    }

    it.each([true, false])("takes a new snapshot of the 12.9.0 job regardless of daily backup (%s)", (withBackup) => {
      installOlderJob(withBackup);
      const previous = "mcp-memory-service[sqlite]==12.9.0";
      const old = current()
        .replace(MEMORY_PINNED_SPEC, previous)
        .replace(/ {4}<key>MCP_MEMORY_TOOL_PROFILE<\/key>\n {4}<string>full<\/string>\n/u, "");
      writeFileSync(plist, old);
      vi.mocked(probeLaunchctl).mockImplementation((args) =>
        args[0] === "print"
          ? { status: 0, stdout: loadedJobOutput(plist).replace(MEMORY_PINNED_SPEC, previous) }
          : { status: 0, stdout: "" },
      );

      const result = upgradeMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: true, daemonRestarted: true, daemonLoaded: true });
      expect(readFileSync(plist, "utf-8")).toBe(current(true));
      expect(readFileSync(result.upgradeBackup as string, "utf-8")).toBe(old);
      expect(result.upgradeDbBackup).toContain("pre-upgrade-");
      expect(
        execFileSync("sqlite3", [result.upgradeDbBackup as string, "SELECT COUNT(*) FROM memories;"], {
          encoding: "utf8",
        }).trim(),
      ).toBe("1");
    });

    it("blocks the upgrade until the Codex deny rule covers the renamed tool", () => {
      const previous = "mcp-memory-service[sqlite]==12.9.0";
      const old = installPinnedJob(previous, true);
      const configPath = join(homedir(), ".codex", "config.toml");
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(
        configPath,
        '[mcp_servers.memory]\nurl = "http://127.0.0.1:18765/mcp"\ndisabled_tools = ["commit_session_legacy"]\n',
      );

      try {
        const result = upgradeMemoryLaunchAgents();

        expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
        expect(result.reason).toContain("Codex memory tool rules");
        expect(readFileSync(plist, "utf-8")).toBe(old);
        expect(changes().map(([verb]) => verb)).toEqual(["unload", "load"]);
      } finally {
        rmSync(configPath, { force: true });
      }
    });

    it("upgrades an 11.7.0 job after a fresh verified backup (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);

      const result = upgradeMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: true, daemonRestarted: true, daemonLoaded: true });
      expect(readFileSync(plist, "utf-8")).toBe(current(true));
      expect(readFileSync(result.upgradeBackup as string, "utf-8")).toBe(old);
    });

    it.each([
      ["mcp-memory-service[sqlite]==99.0.0", true, "agentbrew memory doctor"],
    ])("refuses a job pinned to %s (backup: %s) and names the command (#2494)", (pin, withBackup, command) => {
      const old = installPinnedJob(pin, withBackup);

      const result = upgradeMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(result.reason).toContain(command);
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(vi.mocked(runLaunchctl)).not.toHaveBeenCalled();
    });

    it("restores the 11.7.0 plist when the round trip fails (#2494)", async () => {
      const old = installPinnedJob(OLD_PIN, true);

      const failed = prepareMemoryForMcpSync(
        { agents: [], catalogVersion: "0.3.0", memory: { enabled: true } },
        {
          launchAgentSupported: () => true,
          installLaunchAgents: () => upgradeMemoryLaunchAgents(),
          waitUntilHealthy: async () => true,
          roundTrip: async () => ({ ok: false, step: "store", detail: "synthetic failure" }),
        },
      );

      await expect(failed).rejects.toThrow(
        /failed the store check .*the previous database and memory job were restored/,
      );
      expect(readFileSync(plist, "utf-8")).toBe(old);
    });

    const launchctlCalls = () => vi.mocked(runLaunchctl).mock.calls.map(([args]) => args);
    const changes = () => launchctlCalls().filter(([verb]) => verb === "unload" || verb === "load");
    const preUpgradeCopies = () =>
      readdirSync(defaultMemoryBackupsDir()).filter((name) => /^pre-upgrade-.*\.sqlite$/u.test(name));

    it("copies the database after the old service stops and before the new one starts (#2494)", () => {
      installPinnedJob(OLD_PIN, true);
      const launchd = vi.mocked(runLaunchctl).getMockImplementation();
      const copiesAt: Record<string, number> = {};
      vi.mocked(runLaunchctl).mockImplementation((args, options) => {
        if (args[1] === plist) copiesAt[args[0] as string] = preUpgradeCopies().length;
        return launchd?.(args, options) ?? "";
      });

      const result = upgradeMemoryLaunchAgents();

      expect(copiesAt).toEqual({ unload: 0, load: 1 });
      expect(result.upgradeDbBackup).toContain("pre-upgrade-");
      expect(lockIsHeld()).toBe(false);
    });

    it("does not swap while a maintenance run is active (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      const probe = vi.mocked(probeLaunchctl).getMockImplementation();
      vi.mocked(probeLaunchctl).mockImplementation((args, timeout) =>
        args[1]?.endsWith(MEMORY_MAINTAIN_LABEL)
          ? { status: 0, stdout: "\tstate = running\n" }
          : probe?.(args, timeout),
      );

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toContain("memory maintenance is running");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(changes()).toEqual([]);
      expect(lockIsHeld()).toBe(false);
    });

    it("does not swap while another memory command holds the database (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      mkdirSync(dirname(memoryDbLockPath()), { recursive: true });
      symlinkSync(String(process.ppid), memoryDbLockPath());

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toBe(guard.MEMORY_DB_BUSY);
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(changes()).toEqual([]);
    });

    it("refuses upgrade while an older command holds the legacy lock", () => {
      const old = installPinnedJob(OLD_PIN, true);
      const stateDir = join(homedir(), "fixture-legacy-state");
      const legacyLock = join(stateDir, "agentbrew/memory-db.lock");
      vi.stubEnv("XDG_STATE_HOME", stateDir);
      mkdirSync(dirname(legacyLock), { recursive: true });
      symlinkSync(String(process.ppid), legacyLock);
      try {
        expect(upgradeMemoryLaunchAgents()).toMatchObject({ installed: false, reason: guard.MEMORY_DB_BUSY });
        expect(readFileSync(plist, "utf8")).toBe(old);
        expect(lockIsHeld()).toBe(false);
        expect(changes()).toEqual([]);
      } finally {
        rmSync(legacyLock, { force: true });
      }
    });

    it("restarts the old job when the stopped database cannot be copied (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      writeFileSync(defaultMemoryDbPath(), "synthetic damaged database");

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toContain("could not be verified");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(changes().map(([verb, target]) => [verb, target])).toEqual([
        ["unload", plist],
        ["load", plist],
      ]);
    });

    /** A clock that moves only when the code sleeps; the process lives for `polls` checks. */
    function fakeProcess(polls: number): ProcessWait & { time: () => number } {
      let time = 0;
      let left = polls;
      return {
        now: () => time,
        sleep: (ms) => {
          time += ms;
        },
        alive: () => left-- > 0,
        time: () => time,
      };
    }

    /** `launchctl print` of the running job also names its process. */
    function addProcessId(): void {
      const probe = vi.mocked(probeLaunchctl).getMockImplementation();
      vi.mocked(probeLaunchctl).mockImplementation((args, timeout) => {
        const job = probe?.(args, timeout);
        return job && args[1]?.endsWith(MEMORY_AGENT_LABEL) ? { ...job, stdout: `${job.stdout}\tpid = 4242\n` } : job;
      });
    }

    it("waits for the old process to exit before it copies the database (#2494)", () => {
      installPinnedJob(OLD_PIN, true);
      addProcessId();
      const wait = fakeProcess(3);

      const result = upgradeMemoryLaunchAgents({ processWait: wait });

      expect(result).toMatchObject({ installed: true, daemonLoaded: true });
      expect(wait.time()).toBe(600);
    });

    it("does not load another job when the old process does not stop (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      addProcessId();
      const wait = fakeProcess(Number.POSITIVE_INFINITY);

      const result = upgradeMemoryLaunchAgents({ processWait: wait });

      expect(result.reason).toContain("did not stop within 20 s");
      expect(result.reason).toContain("Stop the remaining process");
      expect(wait.time()).toBe(20_000);
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(preUpgradeCopies()).toEqual([]);
      expect(changes()).toEqual([["unload", plist]]);
      expect(lockIsHeld()).toBe(false);
    });

    /** launchd refuses the upgraded plist and accepts the old one. */
    function refuseNewJob(): void {
      const launchd = vi.mocked(runLaunchctl).getMockImplementation();
      vi.mocked(runLaunchctl).mockImplementation((args, options) => {
        if (args[0] === "load" && args[1] === plist && readFileSync(plist, "utf-8").includes(MEMORY_PINNED_SPEC)) {
          throw new Error("synthetic load failure");
        }
        return launchd?.(args, options) ?? "";
      });
    }

    it("rolls back to the old job when the new one does not load (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      refuseNewJob();

      const result = upgradeMemoryLaunchAgents();

      expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
      expect(result.reason).toContain("did not load (synthetic load failure)");
      expect(result.reason).toContain("the previous database and memory job were restored");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(lockIsHeld()).toBe(false);
    });

    it("restores the matched pair when launchd accepts the job but MCP never answers", () => {
      const old = installPinnedJob(OLD_PIN, true);
      const wait = fakeProcess(0);
      const probe = vi.mocked(spawnProbe).getMockImplementation();
      const launchd = vi.mocked(runLaunchctl).getMockImplementation();
      let startedNewJob = false;
      let probedUnderLock = false;
      const stateDir = join(homedir(), "fixture-legacy-state");
      const legacyLock = join(stateDir, "agentbrew/memory-db.lock");
      vi.stubEnv("XDG_STATE_HOME", stateDir);
      vi.mocked(runLaunchctl).mockImplementation((args, options) => {
        if (args[0] === "load" && args[1] === plist && readFileSync(plist, "utf8").includes(MEMORY_PINNED_SPEC)) {
          startedNewJob = true;
          execFileSync("sqlite3", [
            defaultMemoryDbPath(),
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;",
            ".filectrl persist_wal 1",
            "ALTER TABLE memories ADD COLUMN content TEXT; INSERT INTO memories (content) VALUES ('synthetic startup record');",
          ]);
        }
        return launchd?.(args, options) ?? "";
      });
      vi.mocked(spawnProbe).mockImplementation((command, args, timeout) => {
        if (command !== "/usr/bin/curl") return probe?.(command, args, timeout);
        probedUnderLock =
          lockIsHeld() &&
          !!lstatSync(legacyLock, { throwIfNoEntry: false }) &&
          guard.memoryUpgradeStartAuthorized(homedir()) &&
          !guard.memoryUpgradeRecorded();
        return { status: 7, stdout: "" };
      });
      try {
        const result = upgradeMemoryLaunchAgents({ processWait: wait });
        expect(startedNewJob).toBe(true);
        expect(probedUnderLock).toBe(true);
        expect(result).toMatchObject({ installed: false, upgradeBlocked: true });
        expect(result.reason).toContain("did not answer MCP within 120 s");
        expect(result.reason).toContain("the previous database and memory job were restored");
        expect(wait.time()).toBe(120_000);
        expect(readFileSync(plist, "utf8")).toBe(old);
        expect(changes().filter(([, target]) => target === plist)).toEqual([
          ["unload", plist],
          ["load", plist],
          ["unload", plist],
          ["load", plist],
        ]);
        expect(guard.memoryUpgradeRecorded()).toBe(false);
        expect(lockIsHeld()).toBe(false);
        expect(lstatSync(legacyLock, { throwIfNoEntry: false })).toBeUndefined();
        const rows = execFileSync("sqlite3", [defaultMemoryDbPath(), "SELECT COUNT(*) FROM memories;"], {
          encoding: "utf8",
        });
        expect(rows.trim()).toBe("1");
        const kept = readdirSync(defaultMemoryBackupsDir()).filter((name) => /^failed-upgrade-.*\.sqlite$/u.test(name));
        expect(kept).toHaveLength(1);
        const keptPath = join(defaultMemoryBackupsDir(), kept[0] as string);
        expect(result.reason).toContain(keptPath);
        expect(existsSync(`${keptPath}-wal`)).toBe(true);
        expect(existsSync(`${keptPath}-shm`)).toBe(true);
        expect(
          execFileSync("sqlite3", [keptPath, "SELECT content FROM memories WHERE content IS NOT NULL;"], {
            encoding: "utf8",
          }).trim(),
        ).toBe("synthetic startup record");
      } finally {
        if (probe) vi.mocked(spawnProbe).mockImplementation(probe);
      }
    });

    it("commits an upgrade when MCP first answers after the final startup wait", () => {
      installPinnedJob(OLD_PIN, true);
      const wait = fakeProcess(0);
      const probe = vi.mocked(spawnProbe).getMockImplementation();
      vi.mocked(spawnProbe).mockImplementation((command, args, timeout) => {
        if (command === "/usr/bin/curl" && wait.time() < 120_000) return { status: 7, stdout: "" };
        return probe?.(command, args, timeout);
      });
      try {
        expect(upgradeMemoryLaunchAgents({ processWait: wait })).toMatchObject({ installed: true, daemonLoaded: true });
        expect(wait.time()).toBe(120_000);
        expect(guard.memoryUpgradeRecorded()).toBe(true);
      } finally {
        if (probe) vi.mocked(spawnProbe).mockImplementation(probe);
      }
    });

    it("restores the database with the printed command when the job is not loaded (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      expect(upgradeMemoryLaunchAgents().installed).toBe(true);
      const restore = newestPreUpgradeRestore();
      expect(restore?.command).toBe("agentbrew memory rollback --confirm");
      expect(restore).toBeDefined();
      execFileSync("sqlite3", [defaultMemoryDbPath(), "INSERT INTO memories VALUES (NULL);"]);
      expect(rollbackMemoryDaemonUpgrade(`${restore?.dbBackup}.plist`, "synthetic", restore?.dbBackup)).toContain(
        "the previous database and memory job were restored",
      );

      const rows = execFileSync("sqlite3", [defaultMemoryDbPath(), "SELECT COUNT(*) FROM memories;"]);
      expect(String(rows).trim()).toBe("1");
      expect(readFileSync(plist, "utf-8")).toBe(old);
    });

    /** A synthetic pre-upgrade copy that holds `rows` active records. */
    function writeCopy(name: string, rows: number): void {
      const inserts = "INSERT INTO memories VALUES (NULL);".repeat(rows);
      execFileSync("sqlite3", [
        join(defaultMemoryBackupsDir(), name),
        `CREATE TABLE memories (deleted_at TEXT); ${inserts}`,
      ]);
    }

    it.each([true, false])("never replaces an existing rollback plist (has database: %s)", (hasDb) => {
      const old = installPinnedJob(OLD_PIN, true);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
        const name = "pre-upgrade-2030-01-01T00-00-00-000Z.sqlite";
        const snapshot = join(defaultMemoryBackupsDir(), name);
        if (hasDb) writeCopy(name, 2);
        writeFileSync(`${snapshot}.plist`, "existing synthetic rollback plist");
        const before = hasDb ? readFileSync(snapshot) : undefined;

        expect(upgradeMemoryLaunchAgents()).toMatchObject({
          installed: false,
          upgradeBlocked: true,
          reason: expect.stringContaining("the backup of the stopped database could not be verified"),
        });
        expect(hasDb ? readFileSync(snapshot) : existsSync(snapshot)).toEqual(before ?? false);
        expect(readFileSync(`${snapshot}.plist`, "utf8")).toBe("existing synthetic rollback plist");
        expect(readFileSync(plist, "utf8")).toBe(old);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the 3 newest database copies and removes a killed copy (#2508)", () => {
      installPinnedJob(OLD_PIN, true);
      const dir = defaultMemoryBackupsDir();
      const older = [1, 2, 3, 4].map((day) => `pre-upgrade-2020-01-0${day}.sqlite`);
      const killed = "pre-upgrade-2020-01-05.sqlite.unverified";
      for (const name of older) writeCopy(name, 1);
      for (const name of [killed, `${killed}-wal`]) writeFileSync(join(dir, name), "synthetic");

      const result = upgradeMemoryLaunchAgents();

      const newest = basename(result.upgradeDbBackup as string);
      expect(preUpgradeCopies().sort()).toEqual([older[2], older[3], newest]);
      expect(readdirSync(dir).filter((name) => name.includes(".unverified"))).toEqual([]);
    });

    it("keeps a fuller copy and an unreadable copy through three failed upgrades (#2508)", () => {
      installPinnedJob(OLD_PIN, true);
      const full = "pre-upgrade-2020-01-01.sqlite";
      const unreadable = "pre-upgrade-2020-01-02.sqlite";
      writeCopy(full, 3);
      writeFileSync(join(defaultMemoryBackupsDir(), unreadable), "synthetic");

      // The live database holds one row: fewer than the full copy.
      const copies = [1, 2, 3].map(() => {
        const result = upgradeMemoryLaunchAgents();
        rollbackMemoryDaemonUpgrade(result.upgradeBackup as string, "synthetic failure", result.upgradeDbBackup);
        return basename(result.upgradeDbBackup as string);
      });

      expect(preUpgradeCopies().sort()).toEqual([full, unreadable, ...copies]);
    });

    it("releases the database when launchd cannot say whether maintenance runs (#2508)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      const probe = vi.mocked(probeLaunchctl).getMockImplementation();
      vi.mocked(probeLaunchctl).mockImplementation((args, timeout) => {
        if (args[1]?.endsWith(MEMORY_MAINTAIN_LABEL)) throw new ProbeTimeoutError("launchctl", 5_000);
        return probe?.(args, timeout);
      });

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toContain("memory upgrade did not start: memory maintenance is running or");
      expect(readFileSync(plist, "utf-8")).toBe(old);
      expect(changes()).toEqual([]);
      expect(lockIsHeld()).toBe(false);
    });

    it("returns the failure when the rollback cannot take the lock (#2508)", () => {
      installPinnedJob(OLD_PIN, true);
      const upgraded = upgradeMemoryLaunchAgents();
      vi.spyOn(guard, "acquireMemoryUpgradeLocks").mockImplementation(() => {
        throw new Error("synthetic lock error");
      });

      const reason = rollbackMemoryDaemonUpgrade(upgraded.upgradeBackup as string, "synthetic failure");

      expect(reason).toContain("could not be restored");
    });

    it("leaves no pre-upgrade file when the copy fails half way (#2494)", () => {
      const old = installPinnedJob(OLD_PIN, true);
      vi.spyOn(backup, "sqliteBackup").mockImplementationOnce((_source, dest) => {
        writeFileSync(dest, "synthetic partial copy");
        throw new Error("synthetic full disk");
      });

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toContain("could not be verified");
      expect(readdirSync(defaultMemoryBackupsDir()).filter((name) => name.startsWith("pre-upgrade-"))).toEqual([]);
      expect(newestPreUpgradeRestore()).toBeUndefined();
      expect(readFileSync(plist, "utf-8")).toBe(old);
    });

    it("does not load the old job while the new process still runs (#2494)", () => {
      installPinnedJob(OLD_PIN, true);
      const upgraded = upgradeMemoryLaunchAgents();
      addProcessId();
      vi.mocked(runLaunchctl).mockClear();
      const wait = fakeProcess(Number.POSITIVE_INFINITY);

      const reason = rollbackMemoryDaemonUpgrade(
        upgraded.upgradeBackup as string,
        "synthetic failure",
        upgraded.upgradeDbBackup,
        wait,
      );

      expect(reason).toContain("the new memory process did not stop");
      expect(reason).toContain("agentbrew memory rollback --confirm");
      expect(wait.time()).toBe(20_000);
      expect(changes().map(([verb]) => verb)).toEqual(["unload"]);
      expect(readFileSync(plist, "utf-8")).toBe(current(true));
      expect(lockIsHeld()).toBe(false);
    });

    it("holds the database lock while it waits during a rollback (#2494)", () => {
      vi.stubEnv("XDG_STATE_HOME", undefined);
      installPinnedJob(OLD_PIN, true);
      const upgraded = upgradeMemoryLaunchAgents();
      addProcessId();
      let lockedWhileWaiting = false;
      const wait: ProcessWait = {
        now: () => 0,
        sleep: () => {},
        alive: () => {
          lockedWhileWaiting = lockIsHeld() && !!lstatSync(legacyMemoryDbLockPath(), { throwIfNoEntry: false });
          return false;
        },
      };

      const reason = rollbackMemoryDaemonUpgrade(
        upgraded.upgradeBackup as string,
        "synthetic failure",
        upgraded.upgradeDbBackup,
        wait,
      );

      expect(reason).toContain("the previous database and memory job were restored");
      expect(lockedWhileWaiting).toBe(true);
      expect(lstatSync(legacyMemoryDbLockPath(), { throwIfNoEntry: false })).toBeUndefined();
    });

    it("loads the maintenance job again when launchctl times out before the swap (#2494)", () => {
      installPinnedJob(OLD_PIN, true);
      addMaintenanceJob();
      const probe = vi.mocked(probeLaunchctl).getMockImplementation();
      vi.mocked(probeLaunchctl).mockImplementation((args, timeout) => {
        if (args[1]?.endsWith(MEMORY_AGENT_LABEL) && launchctlCalls().some(([verb]) => verb === "unload")) {
          throw new ProbeTimeoutError("launchctl", 15_000);
        }
        return probe?.(args, timeout);
      });

      const result = upgradeMemoryLaunchAgents();

      expect(result.reason).toContain("launchd could not show the old memory process");
      expect(maintenanceLoaded()).toBe(true);
      expect(lockIsHeld()).toBe(false);
    });

    const maintainPlist = join(homedir(), "Library/LaunchAgents", `${MEMORY_MAINTAIN_LABEL}.plist`);

    /** The daemon and the maintenance job are both loaded. */
    function addMaintenanceJob(): void {
      writeFileSync(maintainPlist, "<plist/>");
      fakeLaunchd(MEMORY_AGENT_LABEL, MEMORY_MAINTAIN_LABEL);
    }

    function maintenanceLoaded(): boolean {
      try {
        runLaunchctl(["print", `gui/0/${MEMORY_MAINTAIN_LABEL}`]);
        return true;
      } catch {
        return false;
      }
    }

    it.each([
      ["success", () => {}, 3],
      ["a refusal", () => {}, Number.POSITIVE_INFINITY],
      ["a rollback", () => refuseNewJob(), 0],
    ])("loads the maintenance job again after %s (#2494)", (_case, arrange, polls) => {
      installPinnedJob(OLD_PIN, true);
      addMaintenanceJob();
      addProcessId();
      arrange();

      upgradeMemoryLaunchAgents({ processWait: fakeProcess(polls) });

      expect(launchctlCalls()).toContainEqual(["unload", maintainPlist]);
      expect(maintenanceLoaded()).toBe(true);
      rmSync(maintainPlist, { force: true });
    });

    it("restores the old plist and restarts it when the upgraded job does not answer", async () => {
      const old = installOlderJob(true);
      const kickstart = vi.fn();

      const failed = prepareMemoryForMcpSync(
        { agents: [], catalogVersion: "0.3.0", memory: { enabled: true } },
        {
          launchAgentSupported: () => true,
          installLaunchAgents: () => upgradeMemoryLaunchAgents(),
          waitUntilHealthy: async () => false,
          kickstart,
        },
      );

      await expect(failed).rejects.toThrow(
        /did not answer tools\/list; the previous database and memory job were restored/,
      );
      expect(readFileSync(plist, "utf-8")).toBe(old);
      const daemonLoads = vi
        .mocked(runLaunchctl)
        .mock.calls.filter(([args]) => args[0] === "load" && args[1] === plist);
      expect(daemonLoads).toHaveLength(2); // the upgrade, then the rollback
    });
  });
});
