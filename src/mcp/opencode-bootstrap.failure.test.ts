import { afterEach, expect, it, vi } from "vitest";
import { bootstrapOpencode } from "./opencode-bootstrap.js";

const host = vi.hoisted(() => ({ installed: false }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "linux",
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: vi.fn((command: string, args: string[]) => {
    if (command === "which" && !host.installed) throw new Error("missing");
    if (command === "curl") return '{"models":[]}';
    if (command === "ollama" && args[0] === "pull") throw new Error("offline");
    return "";
  }),
}));

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

it.each([false, true])("fails setup when installation or model pull fails (installed=%s)", async (installed) => {
  host.installed = installed;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await bootstrapOpencode({ model: "fixture-model" });
  expect([...log.mock.calls, ...error.mock.calls].flat().join("\n")).toContain(
    installed ? "Failed to pull" : "Homebrew not found",
  );
  expect(process.exitCode).toBe(1);
});
