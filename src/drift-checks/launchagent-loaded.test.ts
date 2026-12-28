import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const launchd = vi.hoisted(() => ({
  ownHome: true,
  answers: true,
  /** Labels that `launchctl list` shows. */
  listed: new Set<string>(),
  /** Labels that only `launchctl print gui/<uid>/<label>` finds, as over SSH. */
  printed: new Set<string>(),
  disabled: new Set<string>(),
  /** Verbs that exit 1, and verbs that launchctl cannot run. */
  failing: new Set<string>(),
  unavailable: new Set<string>(),
  /** Every probe runs to its limit and its retry, then times out. */
  hangs: false,
}));
vi.mock("../core/launchctl.js", () => ({
  launchdTargetsThisHome: () => launchd.ownHome,
  runLaunchctl: vi.fn(() => ""),
  probeLaunchctl: vi.fn((args: string[], timeoutMs: number) => {
    if (launchd.hangs) {
      vi.setSystemTime(Date.now() + 4 * timeoutMs);
      throw new Error("launchctl timed out");
    }
    if (!launchd.answers || launchd.unavailable.has(args[0] ?? "")) return undefined;
    if (launchd.failing.has(args[0] ?? "")) return { status: 1, stdout: "" };
    if (args[0] === "list") {
      return { status: 0, stdout: ["PID\tStatus\tLabel", ...[...launchd.listed].map((l) => `-\t0\t${l}`)].join("\n") };
    }
    if (args[0] === "print-disabled") {
      return { status: 0, stdout: [...launchd.disabled].map((l) => `\t"${l}" => disabled`).join("\n") };
    }
    const label = String(args[1]).split("/").at(-1) ?? "";
    return { status: launchd.listed.has(label) || launchd.printed.has(label) ? 0 : 113, stdout: "" };
  }),
}));
const optedOut = vi.hoisted(() => ({ value: false }));
vi.mock("../settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings.js")>()),
  autoRepairOptedOut: () => optedOut.value,
}));

import { probeLaunchctl } from "../core/launchctl.js";
import { expandHome } from "../utils.js";
import { checkLaunchAgentPathDrift } from "./launchagent-path.js";

// Hosted CI is Linux, and the check returns early off macOS.
const realPlatform = process.platform;
afterAll(() => Object.defineProperty(process, "platform", { value: realPlatform }));

const dir = expandHome("~/Library/LaunchAgents");
const CHECK = "com.agentbrew.check";
const EXAMPLE = "com.agentbrew.example-watch";

function writePlist(label: string, extra = ""): string {
  const path = join(dir, `${label}.plist`);
  writeFileSync(path, `<plist><dict><key>Label</key><string>${label}</string>${extra}</dict></plist>`);
  return path;
}

const unloaded = () => checkLaunchAgentPathDrift().filter((item) => item.detail.includes("not loaded"));

/** The plists whose job state launchd could not tell. */
function unknown(): string[] {
  const paths: string[] = [];
  checkLaunchAgentPathDrift(paths);
  return paths;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: "darwin" });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  vi.useRealTimers();
  Object.assign(launchd, { ownHome: true, answers: true, hangs: false });
  launchd.failing.clear();
  launchd.unavailable.clear();
  launchd.listed.clear();
  launchd.printed.clear();
  launchd.disabled.clear();
  optedOut.value = false;
});

describe("a written agentbrew job that launchd did not load (#3081)", () => {
  it("reports the auto-repair job and names agentbrew fix", () => {
    const path = writePlist(CHECK);

    expect(unloaded()).toEqual([
      { agent: "launchagent", type: "launchagent", detail: `${path}: the job is not loaded — run agentbrew fix` },
    ]);
  });

  it("names the load command for a job that agentbrew fix does not load", () => {
    const path = writePlist(EXAMPLE);

    expect(unloaded().map((item) => item.detail)).toEqual([
      `${path}: the job is not loaded — run launchctl load "${path}"`,
    ]);
  });

  it("sends a memory job to agentbrew memory fix", () => {
    writePlist("com.agentbrew.mcp-memory-maintain");

    expect(unloaded()).toEqual([
      expect.objectContaining({ type: "memory-launchagent", detail: expect.stringContaining("memory fix") }),
    ]);
  });

  it("skips a job that the user disabled", () => {
    writePlist(CHECK);
    writePlist(EXAMPLE, "<key>Disabled</key><true/>");
    launchd.disabled.add(CHECK);

    expect(unloaded()).toEqual([]);
  });

  it("asks launchctl once when every job is loaded", () => {
    for (const label of [CHECK, EXAMPLE]) {
      writePlist(label);
      launchd.listed.add(label);
    }

    expect(unloaded()).toEqual([]);
    expect(vi.mocked(probeLaunchctl).mock.calls.map(([args]) => args[0])).toEqual(["list"]);
  });

  it("trusts the gui domain when list runs outside it", () => {
    writePlist(EXAMPLE);
    launchd.printed.add(EXAMPLE);

    expect(unloaded()).toEqual([]);
  });

  it.each(["failing", "unavailable"] as const)("says unknown, not unloaded, when print-disabled is %s", (how) => {
    const path = writePlist(EXAMPLE);
    launchd[how].add("print-disabled");

    expect(unloaded()).toEqual([]);
    expect(unknown()).toEqual([path]);
  });

  it.each(["list", "print"])("says unknown when %s gives no answer", (verb) => {
    const path = writePlist(EXAMPLE);
    launchd.failing.add(verb);

    expect(unloaded()).toEqual([]);
    expect(unknown()).toEqual([path]);
  });

  it("has nothing unknown when every job is loaded", () => {
    writePlist(EXAMPLE);
    launchd.listed.add(EXAMPLE);

    expect(unknown()).toEqual([]);
  });

  it("matches a job by the Label in its plist, not by its file name", () => {
    writeFileSync(join(dir, "com.agentbrew.renamed.plist"), `<key>Label</key><string>${EXAMPLE}</string>`);
    launchd.listed.add(EXAMPLE);

    expect(unloaded()).toEqual([]);
  });

  it("spends at most 5 s on all probes of one check", () => {
    writePlist(EXAMPLE);
    writePlist(CHECK);
    vi.useFakeTimers();
    launchd.hangs = true;
    const started = Date.now();

    expect(unknown()).toHaveLength(2);
    expect(Date.now() - started).toBeLessThanOrEqual(5_000);
  });

  it.each([
    ["launchctl gives no answer", () => Object.assign(launchd, { answers: false })],
    ["HOME is not the user's home", () => Object.assign(launchd, { ownHome: false })],
    ["auto-repair is off", () => Object.assign(optedOut, { value: true })],
  ])("reports nothing when %s", (_name, arrange) => {
    writePlist(CHECK);
    arrange();

    expect(unloaded()).toEqual([]);
  });
});
