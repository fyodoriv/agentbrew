/** Issue 2682: the pickup of from-work-machine issues, with stub gh and orca. */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBrewState } from "./types.js";
import { maybeWorkMachinePickup } from "./work-machine-pickup.js";

// Each pickup run starts many short stub processes.
const stubbedPickupTimeoutMs = 30_000;
const label = { name: "from-work-machine" };
function issue(login: string, extra: object = {}) {
  return { author: { login }, assignees: [], labels: [label], state: "OPEN", ...extra };
}

const ISSUES: Record<number, object> = {
  1: issue("someone"),
  2: issue("me", { assignees: [{ login: "me" }] }),
  3: issue("me", { labels: [label, { name: "Blocked: owner" }] }),
  4: issue("me"),
  5: issue("me"),
  6: issue("me"),
  7: issue("someone"),
};

function stub(bin: string, name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/usr/bin/env node\nconst a = process.argv.slice(2);\n${body}`);
  chmodSync(path, 0o755);
}

function fixture(options: { corporate?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pickup-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  mkdirSync(join(home, ".config/chezmoi"), { recursive: true });
  writeFileSync(join(home, ".config/chezmoi/chezmoi.yaml"), `data:\n  is_enterprise: ${options.corporate ?? false}\n`);
  const started = join(home, "started");
  writeFileSync(started, "");
  // Issue 7 is in another account's repo and comes first, so only the owner check stops it.
  const found = [7, 1, 2, 3, 4, 5, 6].map((number) => ({
    number,
    repository: { nameWithOwner: number === 7 ? "someone/tool" : "me/demo" },
  }));
  stub(
    bin,
    "gh",
    `const say = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v));
if (a[0] === "api") say("me");
else if (a[0] === "search") say(${JSON.stringify(found)});
else say(${JSON.stringify(ISSUES)}[a[2]]);`,
  );
  stub(
    bin,
    "orca",
    `const fs = require("fs");
const ok = (result) => console.log(JSON.stringify({ ok: true, result }));
const verb = a[0] + " " + a[1];
const meter = (used) => ({ status: "ok", updatedAt: Date.now(),
  weekly: { usedPercent: Number(used), resetsAt: Date.now() + 86400000 } });
if (verb === "account list") ok({ rateLimits: {
  claude: { ...meter(process.env.STUB_USED || 10), extraUsage: process.env.STUB_EXTRA ? {} : undefined },
  codex: meter(process.env.STUB_CODEX_USED || 10) } });
else if (verb === "agent models") ok({ models: [{ id: "claude-sonnet-5-6" }] });
else if (verb === "agent list") ok({ agents: process.env.STUB_MISSING ? [] : [{
  worktreeId: "r0::" + process.env.HOME + "/pickup-me-demo-4", state: process.env.STUB_AGENT_STATE || "working" }] });
else if (verb === "repo list") ok({ repos: ["me/demo", "someone/tool"].map((repo, i) =>
  ({ id: "r" + i, gitRemoteIdentity: { canonicalKey: "github.com/" + repo } })) });
else { fs.appendFileSync(${JSON.stringify(started)}, a.join(" ") + "\\n");
  const tree = ${JSON.stringify(home)} + "/" + a[a.indexOf("--name") + 1].replace(/[^A-Za-z0-9._-]+/g, "-");
  if (tree.endsWith("-4") && process.env.STUB_REPLY) {
    if (process.env.STUB_REPLY === "refused") { console.log('{"ok":false}'); process.exitCode = 1; }
    else { fs.mkdirSync(tree); if (process.env.STUB_REPLY === "cut") console.log('{"ok":false,'); }
    return;
  }
  fs.mkdirSync(tree); ok({ worktree: { path: tree } }); }`,
  );
  stub(bin, "claude", "");
  stub(bin, "codex", "");
  stub(
    bin,
    "agentbrew",
    `console.log(JSON.stringify({ settings: [{ key: "implementerAgents", value: process.env.STUB_HOSTS || "claude" },
  { key: "implementerModel", value: "claude-sonnet-5-6" }, { key: "implementerEffort", value: "medium" }] }));`,
  );
  vi.stubEnv("HOME", home);
  vi.stubEnv("PICKUP_STATE_DIR", join(home, ".local/state/agentbrew/work-machine-pickup"));
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("BASH_ENV", undefined);
  vi.stubEnv("ENV", undefined);
  // Inside Orca it names the real CLI, which would read the person's meters.
  vi.stubEnv("ORCA_CLI_COMMAND", undefined);
  const lines: string[] = [];
  const run = (state: Partial<AgentBrewState> = { workMachinePickup: "on" }) =>
    maybeWorkMachinePickup(state as AgentBrewState, { home, log: (line) => lines.push(line) });
  const launched = () =>
    readFileSync(started, "utf-8")
      .split("\n")
      .filter((l) => l.startsWith("worktree create"))
      .map((l) => Number(/--issue (\d+)/.exec(l)?.[1]));
  const calls = () => readFileSync(started, "utf-8");
  return { home, run, lines, launched, calls };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("work-machine pickup", () => {
  it("is off by default", () => {
    const { run, launched } = fixture();
    expect(run({})).toBe("off");
    expect(launched()).toEqual([]);
  });

  it("starts the owner's free issues only, up to the limit, and never twice", {
    timeout: stubbedPickupTimeoutMs,
  }, () => {
    const { run, launched, lines } = fixture();
    expect(run()).toBe("ran");
    expect(launched()).toEqual([4, 5]);
    expect(run()).toBe("ran");
    expect(launched()).toEqual([4, 5]);
    expect(lines.at(-1)).toBe("Work-machine pickup: started 0, running 2/2");
    expect(run({ workMachinePickup: "on", workMachinePickupWorkers: "3" })).toBe("ran");
    expect(launched()).toEqual([4, 5, 6]);
  });

  it("counts a late start for three runs and releases it on idle", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched, lines, home, calls } = fixture();
    const one = { workMachinePickup: "on", workMachinePickupWorkers: "1" } as const;
    vi.stubEnv("STUB_REPLY", "late");
    for (let pass = 0; pass < 3; pass++) {
      expect(run(one)).toBe("ran");
      expect(launched()).toEqual([4]);
      expect(lines.at(-1)).toContain("running 1/1");
    }
    expect(lines).toContain("Start not confirmed for me/demo#4");
    expect(readFileSync(join(process.env.PICKUP_STATE_DIR!, "me@demo-4/path"), "utf8")).toBe(
      join(home, "pickup-me-demo-4"),
    );
    expect(calls()).toContain("--name pickup-me-demo-4 ");
    vi.stubEnv("STUB_AGENT_STATE", "idle");
    expect(run(one)).toBe("ran");
    expect(launched()).toEqual([4, 5]);
  });

  it("expires an unresolved cut reply after six hours without retrying", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched } = fixture();
    const one = { workMachinePickup: "on", workMachinePickupWorkers: "1" } as const;
    vi.stubEnv("STUB_REPLY", "cut");
    vi.stubEnv("STUB_MISSING", "1");
    run(one);
    run(one);
    expect(launched()).toEqual([4]);
    const past = Date.now() / 1000 - 21601;
    utimesSync(join(process.env.PICKUP_STATE_DIR!, "me@demo-4"), past, past);
    expect(run(one)).toBe("ran");
    expect(launched()).toEqual([4, 5]);
  });

  it("reuses a clearly refused slot immediately", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched } = fixture();
    vi.stubEnv("STUB_REPLY", "refused");
    expect(run({ workMachinePickup: "on", workMachinePickupWorkers: "1" })).toBe("ran");
    expect(launched()).toEqual([4, 5]);
    expect(existsSync(join(process.env.PICKUP_STATE_DIR!, "me@demo-4"))).toBe(false);
  });

  it("starts nothing without usage room", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched, lines } = fixture();
    vi.stubEnv("STUB_USED", "97");
    expect(run()).toBe("ran");
    expect(launched()).toEqual([]);
    expect(lines).toContain("No agent has usage room; no worker started");
  });

  it("starts no Codex worker at 91% of the weekly limit", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched, lines } = fixture();
    vi.stubEnv("STUB_HOSTS", "codex");
    vi.stubEnv("STUB_CODEX_USED", "91");
    expect(run()).toBe("ran");
    expect(launched()).toEqual([]);
    expect(lines).toContain("No agent has usage room; no worker started");
  });

  it("puts the stop line in the worker prompt", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, calls } = fixture();
    run();
    expect(calls()).toContain("## Stop line");
    expect(calls()).toContain("--agent claude --running");
  });

  it.each(["done", "idle"])("frees the slot of a %s worker", { timeout: stubbedPickupTimeoutMs }, (state) => {
    const { run, launched } = fixture();
    run();
    vi.stubEnv("STUB_AGENT_STATE", state);
    run();
    expect(launched()).toEqual([4, 5, 6]);
  });

  it("starts nothing when extra billing is reported", { timeout: stubbedPickupTimeoutMs }, () => {
    const { run, launched } = fixture();
    vi.stubEnv("STUB_EXTRA", "1");
    run();
    expect(launched()).toEqual([]);
  });

  it("does not run beside another pickup", { timeout: stubbedPickupTimeoutMs }, async () => {
    const { run, launched, lines, home } = fixture();
    const state = join(home, ".local/state/agentbrew/work-machine-pickup");
    mkdirSync(state, { recursive: true });
    const holder = spawn("python3", [
      "-c",
      "import fcntl,sys,time\nf=open(sys.argv[1],'w')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('locked',flush=True)\ntime.sleep(60)",
      join(state, "lock"),
    ]);
    try {
      await new Promise((done) => holder.stdout.once("data", done));
      run();
      expect(launched()).toEqual([]);
      expect(lines).toContain("Work-machine pickup is already running");
    } finally {
      holder.kill();
    }
  });

  it("does nothing on a corporate machine", () => {
    const { run, launched, home } = fixture({ corporate: true });
    expect(run()).toBe("ran");
    expect(launched()).toEqual([]);
    expect(existsSync(join(home, ".local/state/agentbrew/work-machine-pickup"))).toBe(false);
  });

  it("runs the script from this checkout", () => {
    expect(existsSync(resolve("skill-plugins/workflow/quota-sprint/scripts/pickup.py"))).toBe(true);
  });
});
