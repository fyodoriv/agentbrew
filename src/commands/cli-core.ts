import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import { cliMissingArg } from "../core/cli-error.js";
import { ICON_SUCCESS } from "../ui/output.js";

interface StatusCommandOptions {
  verbose?: boolean;
  json?: boolean;
  fix?: boolean;
  approveCacheRepairs?: boolean;
  ci?: boolean;
  ignoreSessionEnv?: boolean;
  workspaces?: string;
  workspaceName?: string;
}

/**
 * Register top-level commands (init, status, add, remove, import, update,
 * upgrade, export, run, setup) on the root commander program.
 * Extracted from cli.ts to reduce its size; keeps install and default action
 * in cli.ts since they depend on install-specific helpers.
 */
export function registerCoreCommands(program: Command): void {
  const agentfile = program.command("agentfile").description("Manage Agentfile manifests");
  agentfile
    .command("merge <paths...>")
    .description("Merge Agentfile manifests into a single normalized manifest")
    .requiredOption("-o, --output <path>", "Output Agentfile path")
    .action(async (paths: string[], options: { output: string }) => {
      const { writeMergedAgentfile } = await import("../agentfile.js");
      const outputPath = writeMergedAgentfile(paths, options.output);
      console.log(`  ${ICON_SUCCESS} Agentfile written to ${outputPath}`);
    });

  agentfile
    .command("merge-keys")
    .description("Print the Agentfile keys that `agentfile merge` keeps, one per line")
    .action(async () => {
      const { agentfileMergeKeys } = await import("../agentfile.js");
      for (const key of agentfileMergeKeys()) console.log(key);
    });

  program
    .command("init")
    .description(
      "Detect agents, install recommended skills + MCP servers, and sync to all agents (idempotent — safe to re-run)",
    )
    .option("--force", "Re-initialize even if already set up (re-runs team overlay auto-detect)")
    .option("--skip-install", "Skip installing recommended items (detection + sync still run)")
    .option("--skip-sync", "Skip syncing to agents (detection + install still run)")
    .option("--from-state", "Generate an Agentfile from current state (like brew bundle dump)")
    .action(async (options: { force?: boolean; skipInstall?: boolean; skipSync?: boolean; fromState?: boolean }) => {
      if (options.fromState) {
        const { findAgentfilePath, generateAgentfile, writeAgentfile } = await import("../agentfile.js");
        const { withAgentfileLock } = await import("../agentfile-edit.js");
        // Read the state under the lock, so an install at the same moment is not written over.
        const { path, kept } = withAgentfileLock((): { path?: string; kept?: string } => {
          // A project's Agentfile is hand-written work. Only an equal one passes.
          // Compare before the real generation, which can save the state.
          const existing = findAgentfilePath(process.cwd());
          if (existing) {
            const preview = generateAgentfile({ readOnly: true });
            if (preview && preview !== readFileSync(existing, "utf-8")) return { kept: existing };
          }
          const content = generateAgentfile();
          if (!content) return {};
          return { path: existing ?? writeAgentfile(process.cwd(), content) };
        });
        if (kept) {
          console.error(
            `${kept} already exists. Nothing was changed. Move it aside, then run \`agentbrew init --from-state\` again.`,
          );
          process.exitCode = 1;
          return;
        }
        if (!path) {
          console.log(chalk.yellow("No state to export. Run `agentbrew init` first."));
          process.exitCode = 1;
          return;
        }
        console.log(`  ${ICON_SUCCESS} Agentfile written to ${path}`);
        console.log(chalk.dim("  Check it for secrets, then commit it to share your agent setup with your team.\n"));
        return;
      }
      const { init, initForce } = await import("../init.js");
      if (options.force) {
        await initForce({ skipInstall: options.skipInstall, skipSync: options.skipSync });
      } else {
        await init({ skipInstall: options.skipInstall, skipSync: options.skipSync, moveDamagedState: true });
      }
    });

  program
    .command("status")
    .description("Show sync status, drift summary, and health")
    .option("--verbose", "Show full details (agents, servers, sources, skills individually)")
    .option("--json", "Output as JSON")
    .option("--fix", "Auto-repair any detected drift")
    .option("--approve-cache-repairs", "With --fix, approve all skill cache repairs without asking")
    .option("--ci", "CI mode: no color, exit 1 on drift")
    .option("--workspaces <paths>", "Also list per-repo Agentfiles in these workspace folders (comma-separated)")
    .option("--workspace-name <name>", "Like --workspaces, for one workspace named in the tasks CLI config")
    .option(
      "--ignore-session-env",
      "Report agent-session env vars (CLAUDECODE) as warnings, unless a shell startup file exports them",
    )
    .action(async (options: StatusCommandOptions) => {
      if (options.approveCacheRepairs && !options.fix) {
        console.error("--approve-cache-repairs requires --fix.");
        process.exitCode = 2;
        return;
      }
      const { checkHookPrerequisites } = await import("../core/agent-runtime.js");
      if (!checkHookPrerequisites() && options.ci) {
        console.error("status=error reason=missing-jq");
        process.exitCode = 1;
        return;
      }
      if (options.fix || options.ci || options.json) {
        const { healthCheck } = await import("../health.js");
        await healthCheck({
          autoFix: options.fix,
          approveCacheRepairs: options.approveCacheRepairs,
          ci: options.ci,
          json: options.json,
          verbose: options.verbose,
          ignoreSessionEnv: options.ignoreSessionEnv,
        });
        return;
      }
      const { status } = await import("../status.js");
      await status({ verbose: options.verbose });
      const { printWorkspaceStatus } = await import("../core/workspaces.js");
      printWorkspaceStatus(options);
    });

  const warnIfSkillIsBack = async (removed: string, name: string): Promise<void> => {
    if (removed !== "skill") return;
    const { detectItemTypes } = await import("../clean.js");
    const { offSkillKeys } = await import("../skills-off.js");
    const { loadState } = await import("../state.js");
    // A built-in skill keeps its folder. Off is what removed means for it.
    if (offSkillKeys(loadState()).has(name.toLowerCase())) return;
    if (!detectItemTypes(name).includes("skill")) return;
    console.warn(
      `The sync brought the skill ${name} back: a skill folder or \`recommended: true\` still provides it. ` +
        `To keep it off, add it under \`skillsOff:\` in your Agentfile.`,
    );
  };

  const dropFromGlobalAgentfile = async (removed: string, name: string): Promise<void> => {
    const { globalAgentfileDir, removeFromAgentfile } = await import("../agentfile.js");
    if (removed === "skill") removeFromAgentfile(globalAgentfileDir(), name, "skills");
    else if (removed === "source") {
      // The CLI resolves from cwd. Relative declarations resolve from the Agentfile.
      removeFromAgentfile(globalAgentfileDir(), name.startsWith("./") ? resolve(name) : name, "sources");
    } else if (removed !== "command-source") removeFromAgentfile(globalAgentfileDir(), name);
  };

  program
    .command("remove [name]")
    .alias("uninstall")
    .description("Remove an MCP server, source, skill, or command. Use the full path for a command source.")
    .option("--dry-run", "Preview what would be removed without applying")
    .option("-y, --yes", "Skip confirmation prompt")
    .option("-P, --project", "Remove from project Agentfile only (not global)")
    .action(async (name: string | undefined, options: { dryRun?: boolean; yes?: boolean; project?: boolean }) => {
      if (!name) {
        cliMissingArg(
          "Item name",
          "agentbrew remove <name>",
          "Removes an MCP server, source, skill, command, or command-source path.",
          "Run `agentbrew status` to see what's registered.",
        );
        return;
      }
      const { remove, removeProjectItem } = await import("../remove.js");
      if (options.project) {
        await removeProjectItem(name, options);
        return;
      }
      // Before `remove` changes state: this command writes the Agentfile last.
      const { assertAgentfileReadable } = await import("../agentfile-readable.js");
      const { globalAgentfileDir } = await import("../agentfile.js");
      if (!options.dryRun) assertAgentfileReadable(globalAgentfileDir());
      const { autoSync } = await import("../sync-runner.js");
      const removed = await remove(name, { dryRun: options.dryRun, yes: options.yes });
      // Skip autoSync + Agentfile mutation if remove() signalled "not found"
      // via process.exitCode. Running autoSync on a failed remove re-installs
      // everything from the Agentfile — the exact opposite of what the user
      // asked for. See fix/install-remove-unknown-no-sync.
      if (removed && !options.dryRun && !process.exitCode) {
        await dropFromGlobalAgentfile(removed, name);
        await autoSync();
        await warnIfSkillIsBack(removed, name);
      }
    });

  program
    .command("import")
    .description("Import user-added MCP servers from agent configs into agentbrew (syncs to all agents)")
    .option("--from <agent>", "Import from a specific agent (e.g., codex, gemini-cli)")
    .option("--bundle <file>", "Import from an agentbrew export bundle (.yaml or .json)")
    .option("--replace", "Replace existing items instead of skipping (with --bundle)")
    .option("--dry-run", "Preview import without applying changes (with --bundle)")
    .action(async (options: { from?: string; bundle?: string; replace?: boolean; dryRun?: boolean }) => {
      const { autoSync } = await import("../sync-runner.js");
      // An import adds servers that no other step reports, so this sync does.
      const syncImported = () => autoSync({ reportHeldBack: true });
      if (options.bundle) {
        const { importConfig } = await import("../portable.js");
        await importConfig({ file: options.bundle, merge: !options.replace, dryRun: options.dryRun });
        if (!options.dryRun) await syncImported();
        return;
      }
      // `--dry-run` is only plumbed through the --bundle path. For the
      // non-bundle import paths (importAll, importFromAgent) dry-run would
      // silently be ignored — state mutates and autoSync runs. Reject the
      // combination with an explicit error so the flag's advertised
      // contract ("preview without applying") is not violated.
      if (options.dryRun) {
        console.error(
          chalk.red(
            "Error: --dry-run is only supported with --bundle. Run without --dry-run, or pass --bundle <file>.",
          ),
        );
        process.exitCode = 1;
        return;
      }
      const { importAll, importFromAgent } = await import("../import.js");
      if (options.from) {
        await importFromAgent(options.from);
        if (!process.exitCode) await syncImported();
      } else {
        await importAll(syncImported);
      }
    })
    .addHelpText(
      "after",
      `
Examples:
  agentbrew import                    Import servers from all agent configs
  agentbrew import --from codex       Import only from Codex
  agentbrew import --bundle backup.yaml  Restore from an export bundle
  agentbrew import --bundle b.yaml --dry-run  Preview bundle import`,
    );

  program
    .command("upgrade")
    .description("Check for a newer agentbrew release and name the command that installs it")
    .option("--check", "Same as without it: upgrade only checks")
    .action(async (options: { check?: boolean }) => {
      const { upgrade } = await import("../upgrade.js");
      const result = await upgrade(options);
      if (result.updateAvailable || !result.latestVersion) {
        process.exitCode = 1;
      }
    });

  program
    .command("export")
    .description("Export config as a portable bundle (MCP servers, sources, rules, commands)")
    .option("-o, --output <file>", "Output file path (default: agentbrew-export.yaml)")
    .option("--json", "Output as JSON instead of YAML")
    .action(async (options: { output?: string; json?: boolean }) => {
      const { exportConfig } = await import("../portable.js");
      await exportConfig(options);
    });

  program
    .command("setup [server]")
    .description("Configure environment variables for MCP servers (or bootstrap an agent)")
    .option("--model <model>", "Override the default model (for agent bootstrap)")
    .option("--dry-run", "Preview what would be configured without applying")
    .option("--all", "Run the multi-repo setup chain: agentbrew sync, dotfiles, careerbrew, audit-skills")
    .option("--yes", "With --all: skip the question round and use the defaults")
    .option("--force", "With --all: rerun steps a past run finished")
    .option("--dir <dir>", "With --all: folder for the repo clones (default ~/apps)")
    .action(async (server: string | undefined, options: SetupFlags) => {
      if (await handleSetupAll(server, options)) return;
      // Agent bootstrap: `agentbrew setup opencode` installs Ollama + Qwen3 + configures OpenCode
      if (server === "opencode") {
        const { bootstrapOpencode } = await import("../mcp/opencode-bootstrap.js");
        await bootstrapOpencode({ model: options.model, dryRun: options.dryRun });
        return;
      }
      // `--dry-run` is only plumbed through the `setup opencode` path.
      // For the interactive MCP env-var wizard (runMcpSetup) dry-run would
      // silently be ignored. Reject the combination so the flag's advertised
      // contract ("preview without applying") is honoured — mirrors the
      // import --dry-run guard.
      if (options.dryRun) {
        console.error(
          chalk.red("Error: --dry-run is only supported for `agentbrew setup opencode`. Run without --dry-run."),
        );
        process.exitCode = 1;
        return;
      }
      const { runMcpSetup } = await import("../mcp/mcp-setup.js");
      await runMcpSetup({ server });
    });
}

interface SetupFlags {
  model?: string;
  dryRun?: boolean;
  all?: boolean;
  yes?: boolean;
  force?: boolean;
  dir?: string;
}

/** `setup --all` and its flag warnings. Returns true when it handled the command. */
async function handleSetupAll(server: string | undefined, options: SetupFlags): Promise<boolean> {
  if (!options.all) {
    if (options.yes || options.force || options.dir) {
      console.warn(chalk.yellow("Warning: --yes, --force, and --dir only apply with --all; ignoring them."));
    }
    return false;
  }
  if (server || options.model) {
    console.warn(chalk.yellow("Warning: --all ignores the server name and --model."));
  }
  const { runSetupAll } = await import("../setup-all.js");
  const { expandHome } = await import("../utils.js");
  const result = await runSetupAll({
    yes: options.yes,
    dryRun: options.dryRun,
    force: options.force,
    dir: options.dir ? expandHome(options.dir) : undefined,
  });
  if (result.failed.length > 0) process.exitCode = 1;
  return true;
}
