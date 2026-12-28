/**
 * What auto-repair installs on Linux and Windows is what really runs (#3064).
 * The user schedulers are a stub in memory; `which` and `schtasks.exe` are
 * fake tools first on PATH. Nothing here reads or changes a real job.
 */
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeTools } from "../test-utils/fake-tool.js";
import { expandHome } from "../utils.js";

const scheduler = vi.hoisted(() => ({
  table: "",
  readError: "",
  written: [] as string[],
  systemdFails: false,
  timerState: "active",
  disableFails: false,
  calls: [] as string[],
}));

vi.mock("../core/user-scheduler.js", () => ({
  userSchedulersTargetThisHome: () => true,
  readCrontabTable: () => {
    if (scheduler.readError) throw Object.assign(new Error("Command failed"), { stderr: scheduler.readError });
    return scheduler.table;
  },
  writeCrontabTable: (table: string) => {
    scheduler.written.push(table);
    scheduler.table = table;
    return { status: 0 };
  },
  runSystemctlUser: (args: string[]) => {
    scheduler.calls.push(args.join(" "));
    const fails = args[0] === "disable" ? scheduler.disableFails : scheduler.systemdFails;
    if (fails) throw new Error("Failed to connect to bus");
    return "";
  },
  probeSystemctlUser: () => ({
    status: scheduler.timerState === "active" ? 0 : 3,
    stdout: `${scheduler.timerState}\n`,
  }),
}));

import { activeBackend, autoSyncStatus, installAutoSync } from "./auto-sync.js";
import { installCron, uninstallCron } from "./cron.js";
import { resolveAgentBrewCliJsPath, resolveSchedulerNode } from "./scheduler-paths.js";
import { installTaskScheduler } from "./taskscheduler.js";

const MARKER = "# agentbrew auto-sync";
const OTHER_JOB = "*/5 * * * * /usr/bin/backup";
const originalArgv1 = process.argv[1];
const originalPlatform = process.platform;

let fake: ReturnType<typeof installFakeTools> | undefined;
let root: string;
let cliJs: string;
let output: string[];

function useTools(exitCodes: Record<string, number> = {}): ReturnType<typeof installFakeTools> {
  fake?.restore();
  fake = installFakeTools(["which", "schtasks.exe"], exitCodes);
  return fake;
}

function writeCli(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'console.log("ran " + process.argv.slice(2).join(" "));\n');
  return path;
}

beforeEach(() => {
  Object.assign(scheduler, { table: "", readError: "", written: [], systemdFails: false, timerState: "active" });
  Object.assign(scheduler, { disableFails: false, calls: [] });
  rmSync(expandHome("~/.config/systemd"), { recursive: true, force: true });
  root = realpathSync(mkdtempSync(join(tmpdir(), "jobs-")));
  // A space and a percent sign: both break an unquoted cron line.
  cliJs = writeCli(join(root, "a b%c", "dist", "cli.js"));
  process.argv[1] = cliJs;
  useTools();
  output = [];
  vi.spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
  vi.spyOn(console, "error").mockImplementation((line) => output.push(String(line)));
});

afterEach(() => {
  fake?.restore();
  fake = undefined;
  process.argv[1] = originalArgv1;
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.restoreAllMocks();
});

describe("an unreadable crontab", () => {
  it("is never replaced, and install says why", async () => {
    scheduler.readError = "crontab: timed out";

    await installCron();
    await uninstallCron();

    expect(scheduler.written).toEqual([]);
    expect(output.join("\n")).toContain("crontab: timed out");
  });

  it("counts as empty only for `no crontab for <user>`", async () => {
    scheduler.readError = "no crontab for someone";

    await installCron();

    expect(scheduler.written).toHaveLength(1);
  });
});

describe("the cron line", () => {
  it("runs with cron's own PATH", async () => {
    await installCron();
    const line = scheduler.table.split("\n").find((entry) => entry.includes(MARKER)) ?? "";
    // cron strips the five time fields and turns \% back into %.
    const command = line.split(" ").slice(5).join(" ").replaceAll("\\%", "%");

    const run = spawnSync("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf-8" });

    expect(run.status).toBe(0);
    expect(readFileSync(expandHome("~/.local/share/agentbrew/logs/cron.log"), "utf-8")).toContain("ran fix");
  });

  it("replaces a stale entry and keeps the other jobs", async () => {
    scheduler.table = `${OTHER_JOB}\n*/30 * * * * /gone/agentbrew fix ${MARKER}\n`;

    await installCron();

    expect(scheduler.table).toContain(OTHER_JOB);
    expect(scheduler.table).not.toContain("/gone/agentbrew");
    expect(scheduler.table).toContain(resolveSchedulerNode());
    await installCron();
    expect(scheduler.written).toHaveLength(1);
  });
});

describe("a second cron line", () => {
  it("is removed even when the current line is present", async () => {
    await installCron();
    scheduler.table += `*/30 * * * * /gone/agentbrew fix ${MARKER}\n`;

    await installCron();

    expect(scheduler.table.split("\n").filter((line) => line.includes(MARKER))).toHaveLength(1);
    expect(scheduler.table).not.toContain("/gone/agentbrew");
  });
});

describe("the Windows task", () => {
  it("starts Node with cli.js and rewrites an existing task", async () => {
    const tools = useTools();

    await installTaskScheduler();

    const create = tools.calls().find((call) => call.includes("/Create")) ?? [];
    expect(create[create.indexOf("/TR") + 1]).toBe(`"${resolveSchedulerNode()}" "${cliJs}" fix`);
    expect(create).toContain("/F");
  });
});

describe("systemd without a user session", () => {
  const timer = (): string => expandHome("~/.config/systemd/user/agentbrew-check.timer");

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux" });
    scheduler.systemdFails = true;
    // `systemctl --user is-active` prints nothing without a user bus.
    scheduler.timerState = "";
  });

  const enabledEarlier = (): void => {
    const wants = expandHome("~/.config/systemd/user/timers.target.wants");
    mkdirSync(wants, { recursive: true });
    writeFileSync(join(wants, "agentbrew-check.timer"), "");
  };

  it("falls back to cron and removes the unit files", async () => {
    await installAutoSync();

    expect(scheduler.table).toContain(MARKER);
    expect(existsSync(timer())).toBe(false);
    expect(activeBackend()).toBe("cron");
  });

  it("stops an older active timer before its files go", async () => {
    scheduler.timerState = "active";

    await installAutoSync();

    expect(scheduler.calls).toContain("disable --now agentbrew-check.timer");
    expect(scheduler.table).toContain(MARKER);
    expect(existsSync(timer())).toBe(false);
  });

  it.each([
    { name: "an active timer cannot be stopped", state: "active" },
    { name: "the state of an enabled timer is unknown", state: "" },
  ])("keeps the units and adds no cron job when $name", async ({ state }) => {
    enabledEarlier();
    scheduler.timerState = state;
    scheduler.disableFails = true;

    await installAutoSync();

    expect(scheduler.written).toEqual([]);
    expect(existsSync(timer())).toBe(true);
    expect(output.join("\n")).toContain("systemctl --user disable --now agentbrew-check.timer");
  });

  it("shows `not running` with the next step when there is no crontab", async () => {
    useTools({ "which crontab": 1 });
    await installAutoSync();
    output = [];

    await autoSyncStatus();

    expect(existsSync(timer())).toBe(true);
    expect(output.join("\n")).toContain("not running");
    expect(output.join("\n")).toContain("systemctl --user enable --now agentbrew-check.timer");
    expect(output.join("\n")).not.toContain("systemd timer installed");
    expect(output.join("\n")).not.toContain("uses cron");
  });
});

describe("fnm paths", () => {
  it("never keeps a cli.js path that belongs to one shell", () => {
    const installation = join(root, "node-versions", "v1", "installation");
    const real = writeCli(join(installation, "lib", "node_modules", "agentbrew", "dist", "cli.js"));
    mkdirSync(join(root, "fnm_multishells"));
    symlinkSync(installation, join(root, "fnm_multishells", "1_2"));
    process.argv[1] = join(root, "fnm_multishells", "1_2", "lib", "node_modules", "agentbrew", "dist", "cli.js");

    expect(resolveAgentBrewCliJsPath()).toBe(real);
  });

  it("uses fnm's default alias for a Windows Node", () => {
    const installation = join(root, "node-versions", "v1", "installation");
    mkdirSync(installation, { recursive: true });
    writeFileSync(join(installation, "node.exe"), "");
    mkdirSync(join(root, "aliases"));
    symlinkSync(installation, join(root, "aliases", "default"));

    const node = resolveSchedulerNode({ execPath: join(installation, "node.exe"), env: {}, stableLinks: [] });

    expect(node).toBe(join(root, "aliases", "default", "node.exe"));
  });
});
