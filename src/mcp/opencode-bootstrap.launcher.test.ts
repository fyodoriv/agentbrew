import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expandHome } from "../utils.js";

const host = vi.hoisted(() => ({ jobs: "", serving: true, launchctl: vi.fn() }));

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "darwin",
  arch: () => "arm64",
}));
// One `ollama serve` process (pid 10), or none.
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((command: string) => {
    if (command === "curl") {
      if (!host.serving) throw new Error("connection refused");
      return '{"models":[]}';
    }
    if (command === "ollama") return "qwen3:14b";
    if (command === "opencode") return "1.0.0";
    return command === "which" ? "/opt/homebrew/bin/ollama" : "";
  }),
  spawn: vi.fn(),
  spawnSync: vi.fn((command: string) => ({
    status: 0,
    stderr: "",
    stdout: !host.serving
      ? ""
      : command.endsWith("lsof")
        ? "p10\n"
        : command.endsWith("pgrep")
          ? "10\n"
          : "10 ollama serve\n",
  })),
}));
vi.mock("../core/launchctl.js", () => ({
  probeLaunchctl: () => ({ status: 0, stdout: host.jobs }),
  runLaunchctl: host.launchctl,
}));

const plist = () => expandHome("~/Library/LaunchAgents/com.agentbrew.ollama.plist");
const setup = async (dryRun = false) => {
  const { bootstrapOpencode } = await import("./opencode-bootstrap.js");
  await bootstrapOpencode({ model: "qwen3:14b", dryRun });
};
const verbs = () => host.launchctl.mock.calls.map(([args]) => args[0]);

describe("bootstrapOpencode with one healthy Ollama server", () => {
  beforeEach(() => {
    rmSync(plist(), { force: true });
    host.launchctl.mockReset();
    process.exitCode = 0;
    host.serving = true;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("updates its own launcher and reloads it only when the content changes", async () => {
    host.jobs = "10\t0\tcom.agentbrew.ollama\n";

    await setup();
    expect(existsSync(plist())).toBe(true);
    expect(verbs()).toEqual(["unload", "load"]);

    host.launchctl.mockClear();
    await setup();
    expect(verbs()).toEqual([]);
  });

  it("puts the previous launcher back and loads it when launchd refuses the new one", async () => {
    host.jobs = "10\t0\tcom.agentbrew.ollama\n";
    mkdirSync(dirname(plist()), { recursive: true });
    writeFileSync(plist(), "previous launcher");
    let loads = 0;
    host.launchctl.mockImplementation((args: string[]) => {
      if (args[0] === "load" && ++loads === 1) throw new Error("load failed");
    });

    await setup();

    expect(readFileSync(plist(), "utf-8")).toBe("previous launcher");
    expect(loads).toBe(2);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("fails without a model step when the reloaded server never answers", async () => {
    host.jobs = "10\t0\tcom.agentbrew.ollama\n";
    host.launchctl.mockImplementation((args: string[]) => {
      if (args[0] === "load") host.serving = false;
    });
    vi.mocked(console.log).mockClear();

    await setup();

    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("model ready"));
    process.exitCode = 0;
  });

  it("leaves a server that another owner runs", async () => {
    host.jobs = "10\t0\thomebrew.mxcl.ollama\n";

    await setup();

    expect(existsSync(plist())).toBe(false);
    expect(verbs()).toEqual([]);
  });

  it("starts no second server when the Ollama app owns startup but does not answer", async () => {
    host.jobs = "-\t0\tcom.ollama.ollama\n";
    host.serving = false;

    await setup(true);

    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Would start Ollama service"));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Would install optimized launchd agent"));
    expect(existsSync(plist())).toBe(false);
  });
});
