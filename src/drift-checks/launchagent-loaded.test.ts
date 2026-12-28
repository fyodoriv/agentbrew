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
}));
vi.mock("../core/launchctl.js", () => ({
  launchdTargetsThisHome: () => launchd.ownHome,
  runLaunchctl: vi.fn(() => ""),
  probeLaunchctl: vi.fn((args: string[]) => {
    if (!launchd.answers) return undefined;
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

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(process, "platform", { value: "darwin" });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  Object.assign(launchd, { ownHome: true, answers: true });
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
