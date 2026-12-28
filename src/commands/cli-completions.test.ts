import type { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../completions.js", () => ({
  installCompletion: vi.fn(),
}));

import { installCompletion } from "../completions.js";
import { registerCompletionCommands } from "./cli-completions.js";
import { buildTestProgram } from "./test-program.js";

const mockInstallCompletion = vi.mocked(installCompletion);

const buildProgram = (): Command => buildTestProgram(registerCompletionCommands);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("registerCompletionCommands", () => {
  describe("completions install subcommand", () => {
    it("calls installCompletion with no shell arg", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "completions", "install"]);
      expect(mockInstallCompletion).toHaveBeenCalledWith(program, undefined);
    });

    it("passes shell argument to installCompletion", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "completions", "install", "fish"]);
      expect(mockInstallCompletion).toHaveBeenCalledWith(program, "fish");
    });
  });
});
