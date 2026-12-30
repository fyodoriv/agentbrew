import type { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../sync/codex-hook-approvals.js", () => ({
  checkCodexHookApprovals: async () => ({ ok: false, severity: "advisory", count: 1, detail: "review test.sh" }),
}));

vi.mock("../measure/codex-skills.js", () => ({
  doctorCodexSkills: vi.fn(() => ({ ok: true, message: "skills ready" })),
}));

vi.mock("../health.js", () => ({
  fix: vi.fn(),
}));

vi.mock("../lint.js", () => ({
  lint: vi.fn().mockReturnValue(true),
}));

vi.mock("../measure/context-budget.js", () => ({
  measureContextBudget: vi.fn().mockReturnValue({ snapshot: {}, writtenPaths: [], exitCode: 0 }),
}));

vi.mock("../metrics/weekly.js", () => ({
  runShare: vi.fn().mockReturnValue({ dryRun: true, payload: [], invalid: [], sent: 0, message: "Dry run" }),
}));

import { takeFinding } from "../core/events.js";
import { fix } from "../health.js";
import { lint } from "../lint.js";
import { measureContextBudget } from "../measure/context-budget.js";
import { runShare } from "../metrics/weekly.js";
import { registerOpsCommands } from "./cli-ops.js";
import { buildTestProgram } from "./test-program.js";

const mockFix = vi.mocked(fix);
const mockLint = vi.mocked(lint);
const mockMeasureContextBudget = vi.mocked(measureContextBudget);

const buildProgram = (): Command => buildTestProgram(registerOpsCommands);

beforeEach(() => {
  vi.clearAllMocks();
  mockLint.mockReturnValue(true);
});

describe("registerOpsCommands", () => {
  describe("fix command", () => {
    it("calls fix() when invoked", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "fix"]);
      expect(mockFix).toHaveBeenCalledOnce();
    });
  });

  describe("lint command", () => {
    it("does not set exitCode when lint passes", async () => {
      process.exitCode = undefined;
      const program = buildProgram();
      await program.parseAsync(["node", "test", "lint"]);
      expect(mockLint).toHaveBeenCalledOnce();
      expect(process.exitCode).toBeUndefined();
    });

    it("sets exitCode to 1 when lint fails", async () => {
      process.exitCode = undefined;
      mockLint.mockReturnValueOnce(false);
      takeFinding();
      const program = buildProgram();
      await program.parseAsync(["node", "test", "lint"]);
      expect(mockLint).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(1);
      expect(takeFinding()).toBe(true);
      process.exitCode = undefined;
    });
  });

  describe("measure context command", () => {
    it("calls measureContextBudget and respects exit code", async () => {
      process.exitCode = undefined;
      mockMeasureContextBudget.mockReturnValueOnce({
        snapshot: {} as never,
        writtenPaths: ["/tmp/latest.json"],
        exitCode: 1,
      });
      const program = buildProgram();
      await program.parseAsync(["node", "test", "measure", "context"]);
      expect(mockMeasureContextBudget).toHaveBeenCalledWith({
        json: undefined,
        dryRun: undefined,
        skipCcusage: undefined,
        quiet: undefined,
        ifStaleMs: undefined,
      });
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    });

    it("passes --quick and --if-stale to measureContextBudget", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "measure", "context", "--quick", "--if-stale", "6h"]);
      expect(mockMeasureContextBudget).toHaveBeenCalledWith({
        json: undefined,
        dryRun: undefined,
        skipCcusage: true,
        quiet: true,
        ifStaleMs: 6 * 60 * 60 * 1000,
      });
    });
  });

  it("reports native pin drift without making doctor a repair command", async () => {
    const pins = await import("../hooks/native-pins.js");
    const check = vi.spyOn(pins, "nativePinWarning").mockReturnValue("slow hook warning");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(["node", "test", "doctor"]);
      expect(check).toHaveBeenCalledWith(expect.any(String), "doctor");
      expect(warn).toHaveBeenCalledWith("slow hook warning");
    } finally {
      check.mockRestore();
      warn.mockRestore();
    }
  });

  it("includes approval advice in doctor JSON without failing the command", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      takeFinding();
      await buildProgram().parseAsync(["node", "test", "doctor", "--json"]);
      expect(JSON.parse(log.mock.calls.at(-1)?.[0])).toMatchObject({
        codexHookApprovals: { severity: "advisory", count: 1 },
      });
      expect(takeFinding()).toBeFalsy();
    } finally {
      log.mockRestore();
    }
  });

  it("registers the Codex skill doctor", () => {
    expect(
      buildProgram()
        .commands.find((command) => command.name() === "doctor")
        ?.description(),
    ).toContain("Codex");
  });

  describe("deprecated aliases removed", () => {
    it("`log` is not a valid command", async () => {
      const program = buildProgram();
      await expect(program.parseAsync(["node", "test", "log"])).rejects.toThrow();
    });

    it("`check` is not a valid command", async () => {
      const program = buildProgram();
      await expect(program.parseAsync(["node", "test", "check"])).rejects.toThrow();
    });

    it("`rollback` is not a valid command", async () => {
      const program = buildProgram();
      await expect(program.parseAsync(["node", "test", "rollback"])).rejects.toThrow();
    });

    it("`clean` is not a valid command", async () => {
      const program = buildProgram();
      await expect(program.parseAsync(["node", "test", "clean", "my-skill"])).rejects.toThrow();
    });
  });

  describe("metrics share command", () => {
    it("defaults to the saved dry-run state and passes the sink", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "metrics", "share", "--sink", "dir:/tmp/x"]);
      expect(vi.mocked(runShare)).toHaveBeenCalledWith(
        expect.objectContaining({ sink: "dir:/tmp/x", dryRun: undefined }),
      );
    });

    it("--dry-run forces a dry run and --send forces a send", async () => {
      await buildProgram().parseAsync(["node", "test", "metrics", "share", "--dry-run"]);
      expect(vi.mocked(runShare)).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: true }));
      await buildProgram().parseAsync(["node", "test", "metrics", "share", "--send", "--schedule", "weekly"]);
      expect(vi.mocked(runShare)).toHaveBeenLastCalledWith(
        expect.objectContaining({ dryRun: false, schedule: "weekly" }),
      );
    });
  });
});
