import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Add, apply and sync run for real, in the scratch HOME. The one change: the sync
// after a command runs its MCP module only, because no other module owns a server.
vi.mock("../sync-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sync-runner.js")>();
  return {
    ...actual,
    autoSync: () =>
      actual.runSyncWithErrorCollection(
        actual.buildSyncModules({ quiet: true }).filter((module) => module.name === "mcp"),
        { installAgentfileItems: true, skipAgentfileRulesCheck: true, syncModules: ["mcp"] },
      ),
  };
});

import { saveState } from "../state.js";
import { autoSync, buildSyncModules, runSyncWithErrorCollection } from "../sync-runner.js";
import { registerCoreCommands } from "./cli-core.js";
import { registerInstallCommand } from "./cli-install.js";
import { registerMcpCommands } from "./cli-mcp.js";
import { buildTestProgram } from "./test-program.js";

interface Entry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentConfig = () => join(homedir(), ".kiro", "settings", "mcp.json");
const SEED = "seed-server";
/** A clone, a runtime check and three syncs. */
const GIT_INSTALL_TEST_MS = 60_000;
const DOCS_URL = "https://docs.example.com/mcp";
const DOCS_AUTH = "Bearer ${DOCS_TOKEN}";
let projectDir: string;
let savedArgv: string[];

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerMcpCommands(p, autoSync);
    registerCoreCommands(p);
  });
  await program.parseAsync(process.argv);
}

/** `agentbrew sync`, the MCP part: it prunes by default. */
async function syncTwice(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    await runSyncWithErrorCollection(
      buildSyncModules({ quiet: true, prune: true }).filter((module) => module.name === "mcp"),
      { skipAgentfileRulesCheck: true, syncModules: ["mcp"] },
    );
  }
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const agentServers = (): Record<string, Entry> => readJson(agentConfig()).mcpServers ?? {};
const stateServers = (): Array<Entry & { name: string }> =>
  (yaml.load(readFileSync(join(configDir(), "state.yaml"), "utf8")) as { mcpServers?: never[] }).mcpServers ?? [];
const stateServer = (name: string) => stateServers().find((server) => server.name === name);
const agentfileEntry = (name: string) => {
  const raw = yaml.load(readFileSync(join(configDir(), "Agentfile.yaml"), "utf8")) as {
    mcp?: Array<string | (Entry & { name: string })>;
  };
  return (raw.mcp ?? []).find((entry) => (typeof entry === "string" ? entry : entry.name) === name);
};

/** A person adds a server to the agent's own file, without agentbrew. */
function addByHand(name: string, entry: Entry): void {
  const raw = readJson(agentConfig());
  raw.mcpServers = { ...raw.mcpServers, [name]: entry };
  writeFileSync(agentConfig(), `${JSON.stringify(raw, null, 2)}\n`);
}

/** A local repository that `install --git` can clone and start without a build. */
function makeServerRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), "process.stdin.resume();\n");
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "git-server", version: "1.0.0" })}\n`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "--initial-branch=main");
  git("add", "index.js", "package.json");
  git("commit", "-m", "init");
}

const printed = () =>
  [console.log, console.warn, console.error].flatMap((spy) => vi.mocked(spy).mock.calls.flat()).join("\n");

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  process.env.AGENTBREW_MCPM_BIN = join(homedir(), "no-mcpm-here");
  for (const dir of [configDir(), join(homedir(), ".kiro")]) rmSync(dir, { recursive: true, force: true });
  projectDir = mkdtempSync(join(homedir(), "project-"));
  vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  mkdirSync(configDir(), { recursive: true });
  mkdirSync(join(homedir(), ".kiro", "settings"), { recursive: true });
  writeFileSync(join(configDir(), "Agentfile.yaml"), `mcp:\n  - name: ${SEED}\n    command: node\n`);
  writeFileSync(agentConfig(), '{ "mcpServers": {} }\n');
  saveState({
    agents: [
      {
        name: "kiro",
        detected: true,
        skillsDir: join(homedir(), ".kiro", "skills"),
        mcpConfig: agentConfig(),
      },
    ],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
  } as never);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  delete process.env.AGENTBREW_MCPM_BIN;
  vi.restoreAllMocks();
});

describe("a server a person adds stays through the syncs that follow", () => {
  it("keeps a server from `mcp add`", async () => {
    await agentbrew("mcp", "add", "added-server", "--command", "node", "--args", "server.js");
    await syncTwice();

    expect(agentServers()["added-server"]).toMatchObject({ command: "node", args: ["server.js"] });
    expect(stateServer("added-server")).toBeDefined();
  });

  it(
    "keeps a server from `install --git`",
    async () => {
      const repo = join(projectDir, "git-server");
      makeServerRepo(repo);

      await agentbrew("install", "--git", repo, "--yes");
      await syncTwice();

      expect(agentServers()["git-server"]).toBeDefined();
      expect(stateServer("git-server")).toBeDefined();
    },
    GIT_INSTALL_TEST_MS,
  );
});

describe("an added server keeps its url and headers", () => {
  it.each([
    ["the --url flag", ["install", "docs", "--url", DOCS_URL, "--headers", `Authorization=${DOCS_AUTH}`]],
    [
      "the -- form",
      ["install", "docs", "--url", DOCS_URL, "--headers", `Authorization=${DOCS_AUTH}`, "--", "node", "bridge.js"],
    ],
  ])("keeps them through %s", async (_form, argv) => {
    await agentbrew(...argv);
    await syncTwice();

    expect(stateServer("docs")).toMatchObject({ url: DOCS_URL, headers: { Authorization: DOCS_AUTH } });
    expect(agentfileEntry("docs")).toMatchObject({ url: DOCS_URL, headers: { Authorization: DOCS_AUTH } });
    expect(agentServers().docs?.headers?.Authorization).toContain("DOCS_TOKEN");
  });
});

describe("a second install of a name", () => {
  it("applies the new settings", async () => {
    await agentbrew("install", "tool", "--command", "node", "--args", "old.js", "--env", "MODE=old");
    await agentbrew("install", "tool", "--command", "node", "--args", "new.js", "--env", "MODE=new");
    await syncTwice();

    const expected = { args: ["new.js"], env: { MODE: "new" } };
    expect(agentServers().tool).toMatchObject(expected);
    expect(stateServer("tool")).toMatchObject(expected);
    expect(agentfileEntry("tool")).toMatchObject(expected);
  });
});

describe("a name that agentbrew no longer manages", () => {
  const hand: Entry = { command: "node", args: ["by-hand.js"] };

  it("leaves a hand-added server alone after `remove`", async () => {
    await agentbrew("install", "tool", "--command", "node", "--args", "managed.js");
    await agentbrew("remove", "tool", "--yes");
    expect(agentServers().tool).toBeUndefined();

    addByHand("tool", hand);
    await syncTwice();

    expect(agentServers().tool).toMatchObject(hand);
  });

  it("leaves it alone after the name left the Agentfile", async () => {
    await agentbrew("install", "tool", "--command", "node", "--args", "managed.js");
    const agentfile = join(configDir(), "Agentfile.yaml");
    writeFileSync(agentfile, `mcp:\n  - name: ${SEED}\n    command: node\n`);
    await syncTwice();
    expect(agentServers().tool).toBeUndefined();

    addByHand("tool", hand);
    await syncTwice();

    expect(agentServers().tool).toMatchObject(hand);
  });
});

describe("a literal value in a sensitive header", () => {
  const literal = "plain-value-123";
  const install = (header: string, ...scope: string[]) =>
    agentbrew("install", "docs", ...scope, "--headers", header, "--", "node", "bridge.js");

  it.each([
    "Authorization",
    "X-Api-Key",
    "X-Access-Token",
    "X-Client-Secret",
  ])("stops `--local` before any write for %s", async (name) => {
    await install(`${name}=${literal}`, "--local");

    expect(process.exitCode).toBe(1);
    expect(existsSync(join(projectDir, "Agentfile.yaml"))).toBe(false);
    expect(printed()).toContain(name);
    expect(printed()).toContain("${NAME}");
    expect(printed()).not.toContain(literal);
  });

  it("lets `--local` write a ${NAME} reference", async () => {
    await install(`Authorization=${DOCS_AUTH}`, "--local");

    expect(readFileSync(join(projectDir, "Agentfile.yaml"), "utf8")).toContain("DOCS_TOKEN");
  });

  it("writes it to the global Agentfile and names the better form", async () => {
    await install(`Authorization=${literal}`);

    expect(agentfileEntry("docs")).toMatchObject({ headers: { Authorization: literal } });
    expect(printed()).toContain("Authorization=${NAME}");
    expect(printed()).not.toContain(literal);
  });
});

describe("`install --git` when only the Agentfile write fails", () => {
  it(
    "reports a partial result and names the file",
    async () => {
      const repo = join(projectDir, "git-server");
      makeServerRepo(repo);
      // Reads follow the link; a write needs a new file in the locked folder.
      const locked = join(projectDir, "locked");
      const agentfile = join(configDir(), "Agentfile.yaml");
      mkdirSync(locked);
      renameSync(agentfile, join(locked, "Agentfile.yaml"));
      symlinkSync(join(locked, "Agentfile.yaml"), agentfile);
      chmodSync(locked, 0o500);

      try {
        await agentbrew("install", "--git", repo, "--yes");
      } finally {
        chmodSync(locked, 0o700);
      }

      expect(stateServer("git-server")).toBeDefined();
      expect(process.exitCode).toBe(1);
      expect(printed()).toContain("partial");
      expect(printed()).toContain(agentfile);
      expect(printed()).not.toContain("refused");
    },
    GIT_INSTALL_TEST_MS,
  );
});
