import { Command } from "commander";
import { expect, it } from "vitest";
import { registerOpsCommands } from "../commands/cli-ops.js";

function measure() {
  const program = new Command();
  registerOpsCommands(program);
  return program.commands.find((command) => command.name() === "measure")!;
}

it("exposes changes, imports and weekly delivery under measure", () => {
  expect(measure().commands.map((command) => command.name())).toEqual(
    expect.arrayContaining(["change", "pr-sync", "week"]),
  );
});
