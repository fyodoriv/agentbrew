import type { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../completions.js", () => ({
  installCompletion: vi.fn(),
  uninstallCompletion: vi.fn(),
}));

import { installCompletion, uninstallCompletion } from "../completions.js";
import { registerCompletionCommands } from "./cli-completions.js";
import { buildTestProgram } from "./test-program.js";

const mockInstallCompletion = vi.mocked(installCompletion);
const mockUninstallCompletion = vi.mocked(uninstallCompletion);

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

  describe("completions uninstall subcommand", () => {
    it("calls uninstallCompletion with no shell arg", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "completions", "uninstall"]);
      expect(mockUninstallCompletion).toHaveBeenCalledWith(undefined);
    });

    it("passes shell argument to uninstallCompletion", async () => {
      const program = buildProgram();
      await program.parseAsync(["node", "test", "completions", "uninstall", "zsh"]);
      expect(mockUninstallCompletion).toHaveBeenCalledWith("zsh");
    });
  });
});
