import type { Command } from "commander";
import { installCompletion, uninstallCompletion } from "../completions.js";

export function registerCompletionCommands(program: Command): void {
  const completionsCmd = program.command("completions").description("Shell completions (bash, zsh, fish)");

  completionsCmd
    .command("install [shell]")
    .description("Install shell completions to the appropriate location")
    .action((shell?: string) => {
      installCompletion(program, shell);
    });

  completionsCmd
    .command("uninstall [shell]")
    .description("Remove installed shell completions")
    .action((shell?: string) => {
      uninstallCompletion(shell);
    });
}
