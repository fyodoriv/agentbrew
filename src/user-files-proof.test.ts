import { expect, it, vi } from "vitest";
import { runScenarioCli } from "./real-e2e/scenario-fixture.js";

vi.mock("./real-e2e/scenario-fixture.js", () => ({
  seedScenarioState: vi.fn(),
  runScenarioCli: vi.fn(),
}));

it("identifies failed proof commands and prints only a scrubbed stderr tail", async () => {
  const script = "../scripts/user-files-proof.ts";
  const { measure } = await import(script);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(runScenarioCli)
    .mockResolvedValue({ stdout: "", stderr: "" })
    .mockRejectedValueOnce({ code: 7, stderr: `discard me\n${"line\n".repeat(12)}token=fixture-value\nsync stopped\n` })
    .mockResolvedValueOnce({ stdout: "", stderr: "" })
    .mockResolvedValueOnce({ stdout: "", stderr: "" })
    .mockRejectedValueOnce({ code: 9, stderr: "fix stopped" });
  try {
    expect((await measure()).failedRuns).toBe(2);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0].join(" ")).toMatch(/sync.*exit 7[\s\S]*token=<secret>\nsync stopped/);
    expect(log.mock.calls[0].join(" ")).not.toMatch(/discard me|fixture-value/);
    expect(log.mock.calls[1].join(" ")).toMatch(/fix.*exit 9[\s\S]*fix stopped/);
  } finally {
    log.mockRestore();
  }
});
