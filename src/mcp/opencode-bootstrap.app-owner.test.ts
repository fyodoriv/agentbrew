import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ defer: vi.fn() }));

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "darwin",
  arch: () => "arm64",
}));
// Two `ollama serve` processes: the app's server and a competing launcher.
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => Buffer.from("")),
  spawn: vi.fn(),
  spawnSync: vi.fn((command: string) => ({
    status: 0,
    stderr: "",
    stdout: command.endsWith("lsof")
      ? "p10\n"
      : command.endsWith("pgrep")
        ? "10\n20\n"
        : "10 ollama serve\n20 ollama serve\n",
  })),
}));
vi.mock("../core/launchctl.js", () => ({
  probeLaunchctl: () => ({ stdout: "1\t0\tcom.ollama.ollama\n20\t0\tcom.agentbrew.ollama\n" }),
  runLaunchctl: vi.fn(),
}));
vi.mock("./ollama-app-owner.js", async (original) => ({
  ...(await original<typeof import("./ollama-app-owner.js")>()),
  deferToOllamaApp: app.defer,
}));

describe("bootstrapOpencode when the Ollama app owns startup", () => {
  it("retires the old launcher before the competing-server check stops setup", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { bootstrapOpencode } = await import("./opencode-bootstrap.js");

    await bootstrapOpencode({ model: "qwen3:14b", dryRun: true });

    expect(app.defer).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("2 competing processes"));
    expect(app.defer.mock.invocationCallOrder[0]).toBeLessThan(error.mock.invocationCallOrder[0]);
    process.exitCode = 0;
    expect(error).toHaveBeenCalledWith(expect.stringContaining("com.agentbrew.ollama manages PID 20"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("11434"));
  });
});
