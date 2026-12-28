import { describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ defer: vi.fn(), ownsStartup: true }));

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
        : "10 /opt/alternate/ollama serve --fixture-arg\n20 ollama serve\n",
  })),
}));
vi.mock("../core/launchctl.js", () => ({
  probeLaunchctl: () => ({
    stdout: `${app.ownsStartup ? "1\t0\tcom.ollama.ollama\n" : ""}20\t0\tcom.agentbrew.ollama\n`,
  }),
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
  });
});

it("identifies the managed competitor without exposing command lines when the app is absent", async () => {
  app.ownsStartup = false;
  vi.clearAllMocks();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { bootstrapOpencode } = await import("./opencode-bootstrap.js");
  const { runLaunchctl } = await import("../core/launchctl.js");
  try {
    await bootstrapOpencode({ model: "qwen3:14b" });
    expect(process.exitCode).toBe(1);
    expect(app.defer).not.toHaveBeenCalled();
    expect(runLaunchctl).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("com.agentbrew.ollama manages PID 20"));
    const output = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
    expect(output).not.toMatch(/alternate|fixture-arg|ollama serve/);
  } finally {
    process.exitCode = 0;
    app.ownsStartup = true;
    vi.restoreAllMocks();
  }
});
