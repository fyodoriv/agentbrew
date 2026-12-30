import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Node version guard — checked before any other setup so the message is always
// readable even if later code uses syntax unavailable on older Node runtimes.
// In the tsup bundle this block runs before any bundled module initialisation.
const [nodeMajor] = process.versions.node.split(".").map(Number);
if (nodeMajor < 20) {
  process.stderr.write(
    `Error: agentbrew requires Node.js 20 or later.\nYou are running Node.js ${process.versions.node}.\nUpgrade at https://nodejs.org/en/download\n`,
  );
  process.exit(1);
}

import chalk from "chalk";
import { Command, Option } from "commander";
import { registerCheckupRunCommand } from "./checkup-run-command.js";
import { checkCliBuildDrift } from "./cli-build-health.js";
import {
  filterSyncModules,
  formatGroupedCommandSections,
  formatHiddenCommands,
  formatUnlistedCommands,
  getHelpExamples,
  matchSyncModules,
  shouldInstallAgentfileItems,
} from "./cli-helpers.js";
import { registerActionsCommand } from "./commands/cli-actions.js";
import { registerBootstrapCommand } from "./commands/cli-bootstrap.js";
import { registerCatalogCommands } from "./commands/cli-catalog.js";
import { registerClassifyCommand } from "./commands/cli-classify.js";
import { registerCompletionCommands } from "./commands/cli-completions.js";
import { registerConfigCommand } from "./commands/cli-config.js";
import { registerCoreCommands } from "./commands/cli-core.js";
import { registerEnvCommands } from "./commands/cli-env.js";
import { registerHooksCommands } from "./commands/cli-hooks.js";
import { registerInfraCommands } from "./commands/cli-infra.js";
import { applyAgentfileAndInstall, registerDefaultAction, registerInstallCommand } from "./commands/cli-install.js";
import { registerLockCommands } from "./commands/cli-lock.js";
import { registerMcpCommands } from "./commands/cli-mcp.js";
import { registerMemoryCommands } from "./commands/cli-memory.js";
import { registerOpsCommands } from "./commands/cli-ops.js";
import { registerSkillsCommands } from "./commands/cli-skills.js";
import { registerSyncSubcommands } from "./commands/cli-sync-subcommands.js";
import { AgentBrewError, ConfigError, errorMessage } from "./core/errors.js";
import { recordEvent, storyForCommand, takeFinding } from "./core/events.js";
import { syncGain, targetedAgentCount } from "./core/gains.js";
import { installOutputRedaction } from "./core/redact-output.js";
import { MEMORY_PINNED_SPEC, MEMORY_UVX_ARGS } from "./memory/constants.js";
import { printMotd } from "./motd.js";
import { registerPluginCommands } from "./plugins/cli-plugin.js";
import { warnInterruptedRefresh } from "./skills/refresh-admission.js";
import { withSourceWarnings } from "./sync/source-read.js";
import {
  autoSync,
  buildSyncModules,
  runSyncParallel,
  runSyncWithErrorCollection,
  type SyncModule,
} from "./sync-runner.js";
import { snapshotBeforeSync } from "./sync-snapshot.js";
import { registerTeamCommands } from "./team/commands/cli-team.js";
import { type UpdateResult, update } from "./update.js";

declare const __AGENTBREW_CHECKOUT_VERSION__: { release: string; display: string } | null;
const checkoutVersion = typeof __AGENTBREW_CHECKOUT_VERSION__ === "undefined" ? null : __AGENTBREW_CHECKOUT_VERSION__;

let version: string;
try {
  version =
    checkoutVersion?.release ??
    (JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf-8")) as { version: string }).version;
} catch (cause) {
  throw new ConfigError("package.json", "could not read version — file missing or malformed", { cause });
}

/**
 * Command groupings rendered in the top-level `agentbrew --help` output.
 * Every name here must resolve to a command registered in `buildProgram()`;
 * a test in `src/cli.test.ts` pins this invariant so a rename or delete can't
 * silently leave a stale name behind (as happened with `team` pre-#747).
 */
export const HELP_COMMAND_GROUPS: ReadonlyArray<{ title: string; names: readonly string[] }> = [
  // Two visible groups for the common case. `sync` subsumes `init` (auto-detects
  // agents + installs recommended on first run, repairs drift on subsequent
  // runs), so `init` no longer needs to be in the top-line UX. Everything else
  // either has a narrower purpose (install/catalog/remove for ad-hoc catalog
  // ops, upgrade for the CLI itself) or has been demoted to "Advanced".
  { title: "Core", names: ["sync", "status", "config"] },
  { title: "Catalog", names: ["catalog", "install", "remove"] },
  { title: "Ops", names: ["upgrade"] },
  // Commands documented in user-stories / VISION.md / README.md but not part
  // of the primary flow most users need. Locked down by
  // `src/docs/user-story-cli-references.test.ts` — every `agentbrew <subcommand>`
  // reference in those docs must resolve to a non-hidden command, so anything
  // here is still tab-completable, `--help`-visible, and CI-protected. They're
  // just rendered below the fold.
  //
  // `init` lives here as an explicit alias for users with muscle memory or CI
  // scripts that call `agentbrew init`; functionally `sync` now does the same.
  // `setup`, `env`, `lint`, `import`, `export` are real but narrower workflows.
  {
    title: "Advanced",
    names: [
      "init",
      "setup",
      "env",
      "lint",
      "doctor",
      "measure",
      "import",
      "export",
      "lock",
      "completions",
      "hook",
      "auto-sync",
      "rules",
      "commands",
      "agents",
      "agentfile",
      "mcp",
      "memory",
      "classify",
      "bootstrap",
      "actions",
    ],
  },
];

// Remove these migration hints after the first release containing #1567.
const retiredCommands = new Map([
  ["completions generate", "agentbrew completions install [shell] to write the script to a file"],
  [
    "memory stop-dashboard",
    `uvx ${MEMORY_UVX_ARGS.map((arg) => (arg === MEMORY_PINNED_SPEC ? `'${arg}'` : arg)).join(" ")} stop-dashboard`,
  ],
  ["memory pack update", "agentbrew memory pack install <id> for one pack or agentbrew sync for installed packs"],
]);

function configureProgramRoot(program: Command): void {
  program
    .name("agentbrew")
    .description("Skill manager and sync engine for AI coding tools")
    .version(checkoutVersion?.display ?? version)
    .showSuggestionAfterError(true)
    .allowExcessArguments(true)
    .addHelpText("afterAll", "")
    .configureOutput({
      outputError: (str, write) => {
        // Enhance Commander's default error messages with actionable hints
        if (str.includes("missing required argument")) {
          write(chalk.red(str.trim()));
          write(chalk.dim("  Run with --help to see usage.\n"));
        } else {
          write(chalk.red(str));
        }
      },
    })
    .hook("preSubcommand", (_thisCommand, subcommand) => {
      const isJson = process.argv.includes("--json");
      const subcommandName = subcommand.name();
      const childToken = _thisCommand.args[1];
      const path = _thisCommand.args.slice(0, childToken === "pack" ? 3 : 2).join(" ");
      const replacement = retiredCommands.get(path);
      if (replacement) {
        program.error(`error: unknown command '${path}'. Use ${replacement}`, { code: "commander.unknownCommand" });
      }
      const nestedCommand = subcommand.commands.find(
        (command) => command.name() === childToken || command.aliases().includes(childToken),
      );
      const route = `${subcommandName} ${nestedCommand?.name() ?? ""}`;
      const dataOnStdout = ["env sanitize", "plugin migrate", "plugin port-sync", "agentfile merge-keys"].includes(
        route,
      );
      if (!isJson && subcommandName !== "sync") {
        printMotd(subcommandName, dataOnStdout ? console.error : console.log);
      }
    })
    .configureHelp({
      formatHelp(cmd, helper) {
        if (cmd.parent) {
          // Subcommands use default formatting
          return Object.getPrototypeOf(helper).formatHelp.call(helper, cmd, helper);
        }

        const termWidth = helper.padWidth(cmd, helper);
        const helpWidth = helper.helpWidth ?? 80;

        function formatItem(term: string, description: string): string {
          return helper.formatItem(term, termWidth, description, helper);
        }

        const output: string[] = [];

        output.push(`${helper.styleTitle("Usage:")} ${helper.styleUsage(helper.commandUsage(cmd))}`, "");

        const description = helper.commandDescription(cmd);
        if (description) {
          output.push(helper.boxWrap(helper.styleCommandDescription(description), helpWidth), "");
        }

        // Options
        const optionList = helper
          .visibleOptions(cmd)
          .map((option) =>
            formatItem(
              helper.styleOptionTerm(helper.optionTerm(option)),
              helper.styleOptionDescription(helper.optionDescription(option)),
            ),
          );
        if (optionList.length > 0) {
          output.push(helper.styleTitle("Options:"), ...optionList, "");
        }

        // Grouped commands — includes both visible and hidden
        const allCommands = cmd.commands;
        const commandMap = new Map(allCommands.map((c) => [c.name(), c]));

        // Help-group definitions are pinned at module scope so a test in
        // `src/cli.test.ts` can assert every name resolves to a real command.
        const groups = HELP_COMMAND_GROUPS.map((g) => ({ title: g.title, names: [...g.names] }));

        const visibleCommands = helper.visibleCommands(cmd);
        const listed = new Set<string>();

        output.push(...formatGroupedCommandSections(groups, commandMap, listed, helper, formatItem));
        output.push(...formatUnlistedCommands(visibleCommands, listed, helper, formatItem));
        output.push(...formatHiddenCommands(allCommands, listed, helper, formatItem));
        output.push(...getHelpExamples());

        return output.join("\n");
      },
    });
}

interface SyncCommandOptions {
  workspaceInputs?: readonly string[];
  dryRun?: boolean;
  prune?: boolean;
  sequential?: boolean;
  pull?: boolean;
  rollback?: boolean;
  only?: string;
  discover?: boolean;
  verbose?: boolean;
  agentfile?: string;
  recommended?: boolean;
  workspaces?: string;
  workspaceName?: string;
  replaceOldCopies?: boolean;
  yes?: boolean;
}

async function handleSyncCommand(options: SyncCommandOptions): Promise<void> {
  const started = Date.now();
  let ok = false;
  let ran = false;
  try {
    ran = await runSyncCommand(options);
    if (ran) await reportOldSkillCopies(options);
    ok = !process.exitCode;
  } catch (error) {
    if (!(error instanceof AgentBrewError) || error.code !== "WORKSPACE_AGENTFILE") throw error;
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (!options.dryRun) {
      const gain = syncGain(ok, ran ? await syncedAgentCount(options.only) : 0);
      recordEvent({ event: "sync", story: syncStory(options), ok, ms: Date.now() - started, ...gain });
    }
  }
}

/** After a skills sync, name the folders that still hide a built-in skill. */
async function reportOldSkillCopies(options: SyncCommandOptions): Promise<void> {
  const skills = !options.only || options.only.split(",").some((name) => name.trim() === "skills");
  if (!skills) return;
  try {
    const { handleOldCopies } = await import("./old-skill-copies.js");
    await handleOldCopies({ replace: options.replaceOldCopies, yes: options.yes, dryRun: options.dryRun });
  } catch (error) {
    // The deploy is done, so a plain sync stays a success. A repair that was asked for does not.
    console.log(`  ! old skill copies: ${error instanceof Error ? error.message : String(error)}`);
    if (options.replaceOldCopies) process.exitCode = 1;
  }
}

/** Agents detected on this machine that the sync targets: all of them, or those of the `--only` modules. */
async function syncedAgentCount(only?: string): Promise<number> {
  try {
    const { loadState } = await import("./state.js");
    const detected =
      loadState()
        ?.agents?.filter((agent) => agent.detected)
        .map((agent) => agent.name) ?? [];
    return targetedAgentCount(new Set(detected), only);
  } catch {
    return 0;
  }
}

/** The user story a sync run serves, by its flags (docs/observability.md). */
function syncStory(options: SyncCommandOptions): string {
  if (options.rollback) return "US26";
  if (options.pull) return "US13";
  if (options.agentfile) return "US23";
  if (options.discover) return "US11";
  return "US08";
}

/** A preview or partial pull still ran and needs its reports. */
async function runSyncCommand(options: SyncCommandOptions): Promise<boolean> {
  if (options.pull) {
    const { readUpdateSkillRequests } = await import("./update-skill-policy.js");
    if (!readUpdateSkillRequests(options)) return false;
    const { readLock } = await import("./lock.js");
    readLock();
  }
  if (!options.rollback && (await refuseSyncOnLockDrift(options))) return false;
  const compact = !options.verbose && !options.dryRun;
  const available = buildSyncModules({
    dryRun: options.dryRun,
    prune: options.prune,
    discover: options.discover,
    verbose: options.verbose,
    compact,
  });
  const modules =
    options.rollback || options.only === undefined ? available : filterSyncModules(available, options.only);
  if (!modules) return false;
  let selectedWorkspaceDir: string | undefined;
  const selectedWorkspacePath = () => {
    selectedWorkspaceDir = mkdtempSync(join(tmpdir(), "agentbrew-selected-workspace-"));
    return join(selectedWorkspaceDir, "workspace-Agentfile.yaml");
  };
  try {
    const outputPath = options.only !== undefined && !options.pull ? selectedWorkspacePath : undefined;
    const agentfileBaseDir = options.rollback ? undefined : await handleSyncWorkspaces(options, outputPath);
    if (!options.rollback) snapshotBeforeSync(options);
    return await runPreparedSync(options, modules, compact, agentfileBaseDir);
  } finally {
    if (selectedWorkspaceDir) rmSync(selectedWorkspaceDir, { recursive: true, force: true });
  }
}

async function runPreparedSync(
  options: SyncCommandOptions,
  modules: SyncModule[],
  compact: boolean,
  agentfileBaseDir?: string,
): Promise<boolean> {
  const syncModules = options.only === undefined ? undefined : modules.map(({ name }) => name);
  if (options.pull || options.rollback) {
    const result = await handleSyncEarlyExits(options);
    if (options.pull && !options.dryRun) await publishAfterPull(result, syncModules);
    return result !== undefined && result !== "stopped";
  }

  if (!options.dryRun && !(await emitNativePluginOutput(syncModules, false))) return false;
  await handleSyncFirstRun(options);

  const installAgentfileItems = shouldInstallAgentfileItems(options.only);
  const requestedSkills = await handleSyncAgentfile(options, installAgentfileItems, syncModules, agentfileBaseDir);
  await handleSyncRecommended(options);

  const runnerOpts = {
    snapshotHandled: true,
    skipGlobalAgentfile: options.agentfile ? true : undefined,
    compact,
    installAgentfileItems,
    dryRun: options.dryRun,
    agentfilePath: options.agentfile,
    ...(agentfileBaseDir && { agentfileBaseDir }),
    workspaceInputs: options.workspaceInputs,
    prune: options.prune !== false,
    ...(syncModules && { syncModules }),
    ...(requestedSkills?.length && { requestedSkills }),
  };

  if (options.sequential) {
    await runSyncWithErrorCollection(modules, runnerOpts);
  } else {
    await runSyncParallel(modules, runnerOpts);
  }
  return true;
}

/** In workspace mode, swap the base Agentfile for one merged with every per-repo Agentfile. */
async function handleSyncWorkspaces(
  options: SyncCommandOptions,
  outputPath?: () => string,
): Promise<string | undefined> {
  const workspace = await import("./core/workspaces.js");
  const inputs: string[] = [];
  const merged = workspace.prepareWorkspaceAgentfile(options, outputPath, inputs);
  if (!merged) return undefined;
  options.agentfile = merged;
  options.workspaceInputs = inputs;
  return outputPath ? dirname(workspace.workspaceAgentfilePath()) : undefined;
}

async function publishAfterPull(result: UpdateResult | undefined, syncModules?: string[]): Promise<void> {
  if (process.exitCode) {
    console.warn("Pull failed. Plugin launchers were not refreshed. Fix the errors and rerun agentbrew sync --pull.");
  } else if (result === "deployed") {
    await emitNativePluginOutput(syncModules, true);
  }
}

/** Rollback and pull bypass the regular sync runner. */
async function handleSyncEarlyExits(options: SyncCommandOptions): Promise<UpdateResult | undefined> {
  if (options.rollback) {
    const { rollbackAgentConfigs } = await import("./ops.js");
    if (!(await rollbackAgentConfigs())) process.exitCode = 1;
    return "stopped";
  }
  if (options.pull) {
    // Apply the Agentfile to state first, so the pull sees corrected source URLs
    // and does not fetch (or fail on) entries the Agentfile already dropped.
    const applied = await applyAgentfileBeforePull(options);
    // Install before the pull, so the pull's deploy includes skills the
    // Agentfile newly requests.
    await installAgentfileItemsBeforePull(applied, options);
    const result = await update({
      snapshotHandled: true,
      // The apply step owns pruning for this pull, including workspace and explicit policies.
      pruneGlobalAgentfileSkills: false,
      ...(options.prune === false ? { prune: false } : {}),
      dryRun: options.dryRun ?? false,
      ...(options.only ? { only: options.only } : {}),
      ...(applied?.skillsToInstall.length ? { requestedSkills: applied.skillsToInstall } : {}),
    });
    if (result === "stopped") {
      process.exitCode = 1;
      return "stopped";
    }
    await warnMissingSkillsAfterPull(applied, options);
    await warnChangedRulesAfterPull(options);
    return result;
  }
  return undefined;
}

type AppliedAgentfile = ReturnType<typeof import("./agentfile.js").applyAgentfile>;

/** Apply the explicit or global Agentfile to state ahead of `sync --pull`. Honors --no-prune and --dry-run. */
async function applyAgentfileBeforePull(options: SyncCommandOptions): Promise<AppliedAgentfile> {
  const { applyAgentfile } = await import("./agentfile.js");
  const { expandHome } = await import("./utils.js");
  const { resolveUpdatePolicyPath } = await import("./update-skill-policy.js");
  const target = options.agentfile ?? expandHome("~/.config/agentbrew");
  try {
    const path = resolveUpdatePolicyPath(target, options.agentfile !== undefined);
    if (!path) return undefined;
    const applied = applyAgentfile(path, {
      quiet: true,
      authoritative: options.agentfile === undefined || options.prune !== false,
      pruneOwnedDirs: options.prune !== false,
      includeSkillInstallReport: false,
      ...(options.workspaceInputs && { workspaceInputs: options.workspaceInputs }),
      dryRun: options.dryRun,
      ...(options.only ? { syncModules: options.only.split(",").map((name) => name.trim().toLowerCase()) } : {}),
    });
    if (!applied) throw new Error("Agentfile application returned no result");
    return applied;
  } catch {
    process.exitCode = 1;
    throw new Error(`Agentfile application failed; update aborted (${target}).`);
  }
}

/** `--pull` does not reach the sync runner, so it checks the other rules blocks itself (#992). */
async function warnChangedRulesAfterPull(options: SyncCommandOptions): Promise<void> {
  if (options.only && !filterSyncModules(buildSyncModules({}), options.only)?.some(({ name }) => name === "rules"))
    return;
  const { agentfileRulesSourceId } = await import("./agentfile-apply.js");
  const { warnChangedAgentfileRules } = await import("./sync/owned-agentfile-rules.js");
  const { expandHome } = await import("./utils.js");
  const { loadState } = await import("./state.js");
  // A dry run does not save what it applied, so leave that owner out.
  const target = options.agentfile ?? expandHome("~/.config/agentbrew");
  const applied = agentfileRulesSourceId(/\.ya?ml$/.test(target) ? dirname(target) : target);
  warnChangedAgentfileRules(loadState(), applied);
}

/** Install skills the Agentfile requests. Skipped on --dry-run. */
async function installAgentfileItemsBeforePull(applied: AppliedAgentfile, options: SyncCommandOptions): Promise<void> {
  if (!applied || options.dryRun || !shouldInstallAgentfileItems(options.only)) return;
  const { install: catalogInstall } = await import("./catalog/install.js");
  for (const skillName of applied.skillsToInstall) {
    await catalogInstall(skillName, { skillOnly: true });
  }
  if (applied.recommendedRequested && !options.only) await catalogInstall(undefined, { recommended: true });
}

/** `--pull` does not reach the sync runner, so it checks the listed skills itself (#2776). */
async function warnMissingSkillsAfterPull(applied: AppliedAgentfile, options: SyncCommandOptions): Promise<void> {
  if (options.dryRun || !shouldInstallAgentfileItems(options.only)) return;
  const { warnMissingSkills } = await import("./sync/missing-skills.js");
  warnMissingSkills(applied?.requestedSkills ?? []);
}

/** Fail closed when a locked source or plugin drifted (issue #208, S1/S2). */
async function refuseSyncOnLockDrift(options: SyncCommandOptions): Promise<boolean> {
  if (!options.dryRun) {
    const { recoverPluginsForSync } = await import("./plugins/store.js");
    recoverPluginsForSync();
  }
  if (options.pull) return false;
  const { loadState } = await import("./state.js");
  const state = loadState();
  if (!state) return false;
  const { refuseLockDrift } = await import("./lock.js");
  const { getStateSources } = await import("./agentfile.js");
  return refuseLockDrift(getStateSources(state));
}

/** Publish the native marketplace when needed. Keep redaction current for every live sync. */
async function emitNativePluginOutput(syncModules: readonly string[] | undefined, pulled: boolean): Promise<boolean> {
  try {
    const { writeRedactPatterns } = await import("./plugins/leak-audit.js");
    const modules = syncModules?.filter((name) => name === "hooks" || name === "mcp" || name === "rules");
    if (modules?.length === 0) {
      writeRedactPatterns();
    } else {
      const { emitClaudeNative } = await import("./plugins/claude-native.js");
      if (modules) emitClaudeNative({ modules, prepare: writeRedactPatterns });
      else {
        const skipSettings = pulled && (await claudeExcludedFromPull());
        emitClaudeNative({
          certifyFullOutput: true,
          prepare: writeRedactPatterns,
          ...(skipSettings && { skipSettings }),
        });
      }
    }
    return true;
  } catch (e) {
    console.error(
      `✗ Native Claude Code plugin output failed: ${e instanceof Error ? e.message : String(e)}. Fix the plugin and rerun agentbrew sync.`,
    );
    process.exitCode = 1;
    return false;
  }
}

async function claudeExcludedFromPull(): Promise<boolean> {
  const { loadState } = await import("./state.js");
  const { undetectedAgentNames } = await import("./agents.js");
  return undetectedAgentNames(loadState()).has("claude-code");
}

async function handleSyncFirstRun(options: SyncCommandOptions): Promise<void> {
  if (options.only || options.dryRun) return;
  const { loadState } = await import("./state.js");
  const existingState = loadState();
  if (!existingState || (existingState.agents?.length ?? 0) === 0) {
    const { init } = await import("./init.js");
    // `init` writes the global Agentfile, which ends the first-run install in
    // handleSyncRecommended. So `init` must do that install itself.
    const { shouldInstallRecommendedOnSync } = await import("./sync-recommended.js");
    await init({ skipInstall: !shouldInstallRecommendedOnSync(options), skipSync: true });
  }
}

async function handleSyncAgentfile(
  options: SyncCommandOptions,
  installAgentfileItems: boolean,
  syncModules?: readonly string[],
  agentfileBaseDir?: string,
): Promise<string[] | undefined> {
  if (!options.agentfile) return undefined;
  if (agentfileBaseDir && !options.dryRun) mkdirSync(agentfileBaseDir, { recursive: true, mode: 0o700 });
  return applyAgentfileAndInstall(options.agentfile, {
    installRequestedItems: installAgentfileItems,
    dryRun: options.dryRun,
    // `--no-prune` must also stop the Agentfile apply from pruning state-backed lists.
    authoritative: options.prune !== false,
    ...(syncModules && { syncModules }),
    ...(agentfileBaseDir && { agentfileBaseDir }),
    ...(options.workspaceInputs && { workspaceInputs: options.workspaceInputs }),
  });
}

async function handleSyncRecommended(options: SyncCommandOptions): Promise<void> {
  const { shouldInstallRecommendedOnSync } = await import("./sync-recommended.js");
  if (!shouldInstallRecommendedOnSync(options)) return;
  const { install } = await import("./catalog/install.js");
  await install(undefined, { recommended: true });
}

function registerSyncCommand(program: Command): void {
  program
    .command("sync")
    .description(
      "Detect agents (first run) + install recommended catalog items + deploy MCP, rules, commands, skills to every agent (repairs drift)",
    )
    .addOption(new Option("--dry-run", "Preview changes without applying").conflicts("rollback"))
    .option("--no-prune", "Keep stale items in agent configs (default: prune)")
    .option(
      "--no-recommended",
      "Skip installing recommended catalog items (default: install only when no Agentfile is in effect)",
    )
    .option("--sequential", "Run sync categories sequentially (default is parallel)")
    .option("--pull", "Fetch latest from all sources before syncing")
    .option("--rollback", "Restore agent config files from the last pre-sync snapshot")
    .option(
      "--only <modules>",
      "Run only specific modules (comma-separated: mcp,rules,commands,agents,skills,hooks,models,instructions)",
    )
    .option("--discover", "Discover user-added MCP servers in agent configs")
    .option("--verbose", "Show per-agent and per-skill detail (default: summary only)")
    .option("--agentfile <path>", "Apply an Agentfile from a specific path before syncing")
    .option("--workspaces <paths>", "Also apply every per-repo Agentfile in these workspace folders (comma-separated)")
    .option("--workspace-name <name>", "Like --workspaces, for one workspace named in the tasks CLI config")
    .addOption(
      new Option(
        "--replace-old-copies",
        "Replace your unedited copies that hide a built-in skill (asks first; keeps a backup)",
      ).conflicts("rollback"),
    )
    .option("-y, --yes", "With --replace-old-copies, do not ask")
    .action(handleSyncCommand)
    .addHelpText(
      "after",
      `
Examples:
  agentbrew sync                      Deploy to all agents; with no Agentfile, also install recommended
  agentbrew sync --no-recommended     Deploy to agents WITHOUT installing recommended items
  agentbrew sync --dry-run            Preview changes without applying
  agentbrew sync --pull               Fetch latest from all sources first
  agentbrew sync --only mcp,rules     Sync only MCP servers and rules (skips install)
  agentbrew sync --discover           Show user-added servers not in agentbrew
  agentbrew sync --replace-old-copies Replace old copies that hide a built-in skill
  agentbrew sync --rollback           Restore configs from last snapshot
  agentbrew sync --agentfile ./Agentfile.yaml  Apply a specific Agentfile
  agentbrew sync --workspaces ~/apps/tooling,~/apps/acme  Apply every repo Agentfile in both workspaces`,
    );
}

/**
 * Build the full Commander program with every command registered.
 * Extracted from module scope so tests can introspect the command graph
 * (see `src/cli.test.ts` for the "HELP_COMMAND_GROUPS has no stale names"
 * invariant).
 */
export function buildProgram(): Command {
  const program = new Command();
  configureProgramRoot(program);
  registerSyncCommand(program);
  registerCoreCommands(program);
  registerCheckupRunCommand(program);
  registerConfigCommand(program);
  program
    .command("audit-skills")
    .description("List local skills and commands no source owns, each marked merge, merge?, or adopt")
    .option("--json", "Output as JSON")
    .option("--into <repo>", "The repo to adopt items into (named on each adopt line)")
    .action(async (options: { json?: boolean; into?: string }) => {
      const { showSkillAudit } = await import("./audit-skills.js");
      showSkillAudit(options);
    });
  program
    .command("telemetry")
    .description(
      "Anonymous performance numbers to PostHog EU, only after you say yes: status, on, off, ask, or send (--dry-run shows what would go)",
    )
    .argument("<action>", "status | on | off | ask | send")
    .option("--dry-run", "print the next request body and send nothing")
    .addOption(new Option("--ms <n>", "record-install: time to a clean status check, in ms").hideHelp())
    .addOption(new Option("--ok", "record-install: the status check was clean").hideHelp())
    .addOption(new Option("--auto", "the daily send that a command starts: quiet, with a hard time limit").hideHelp())
    .action(async (action: string, options: { dryRun?: boolean; auto?: boolean; ms?: string; ok?: boolean }) => {
      const t = await import("./core/telemetry.js");
      if (action === "record-install") return recordInstall(options);
      if (!["status", "on", "off", "ask", "send"].includes(action)) {
        console.error(`unknown action ${action}: use status, on, off, ask, or send`);
        process.exitCode = 2;
        return;
      }
      if (action === "send") {
        await telemetrySend(t, options);
        return;
      }
      if (action === "ask") {
        // The installer's consent question. It never asks twice; only an opt-out (--no-telemetry)
        // changes a stored answer. With no project key it prints nothing.
        const { line } = await t.askConsent(version, { install: true });
        if (line) console.log(line);
        return;
      }
      if (action === "on") {
        t.setConsent("yes");
        console.log(t.consentText(version));
      }
      if (action === "off") t.setConsent("no");
      console.log(telemetryStatusLine(t.status()));
    });
  registerActionsCommand(program);
  registerMcpCommands(program, autoSync);
  registerMemoryCommands(program);
  registerCatalogCommands(program);
  registerOpsCommands(program, version);
  registerSkillsCommands(program);
  registerLockCommands(program);
  registerCompletionCommands(program);
  registerSyncSubcommands(program, autoSync);
  registerHooksCommands(program);
  registerInfraCommands(program, autoSync);
  registerEnvCommands(program);
  registerTeamCommands(program);
  registerPluginCommands(program);
  registerClassifyCommand(program);
  registerBootstrapCommand(program);
  registerInstallCommand(program);
  registerDefaultAction(program);
  recordCommandEvents(program);
  return program;
}

/**
 * The command that has started and has no `command` event yet. CLI-process
 * scope: one per process, set before the action and cleared when its event is
 * written. The exit guard reads it, so a run that throws or calls
 * `process.exit` in its action still leaves one event.
 */
let openCommand: { command: string; leaf: string; started: number } | undefined;
let exitGuardSet = false;

/** Write the open command's event, at most once per run. */
function closeCommandEvent(ok: boolean, finding = false): void {
  const open = openCommand;
  if (!open) return;
  openCommand = undefined;
  recordEvent({
    event: "command",
    command: open.command,
    story: storyForCommand(open.command),
    ok: ok || finding,
    ms: Date.now() - open.started,
    finding,
  });
}

/**
 * The process `exit` listener: a command that never reached the postAction
 * hook (it threw, or its action called `process.exit`) gets its event here.
 * It is synchronous, as an exit listener must be. Exported for tests.
 */
export function recordCommandEventAtExit(code: number): void {
  // The watcher runs for hours and ends itself: its uptime is not a command duration.
  if (openCommand?.command === "auto-sync" && openCommand.leaf === "watch") return;
  closeCommandEvent(code === 0);
}

/** Refuse invalid sync input before startup or command event handling. */
function refuseInvalidSyncSelection(program: Command, action: Command): void {
  const { only, rollback } = action.opts<SyncCommandOptions>();
  if (only === undefined) return;
  const result = matchSyncModules(buildSyncModules({}), only);
  if ("error" in result) {
    if (rollback) {
      console.warn(`${result.error} ${result.hint}. Rollback ignores --only and restores the whole snapshot.`);
      return;
    }
    program.error(`${result.error}\n${result.hint}`, {
      code: "commander.invalidArgument",
      exitCode: 1,
    });
  }
}

function localDelivery(action: Command): boolean {
  return action.parent?.name() === "measure" && ["change", "pr-sync", "week"].includes(action.name());
}

/** Local delivery commands skip both the event log and daily send. */
function recordCommandEvents(program: Command): void {
  program.hook("preAction", (_root, action) => {
    if (localDelivery(action)) return;
    let top = action;
    while (top.parent && top.parent !== program) top = top.parent;
    warnInterruptedRefresh(top.name(), top.opts());
    if (top.name() === "sync") {
      refuseInvalidSyncSelection(program, action);
      for (const item of checkCliBuildDrift()) console.warn(`⚠ ${item.detail}`);
      if (!process.argv.includes("--json")) printMotd("sync");
    }
    if (!exitGuardSet) {
      exitGuardSet = true;
      process.on("exit", recordCommandEventAtExit);
    }
    takeFinding();
    openCommand = { command: top.name(), leaf: action.name(), started: Date.now() };
  });
  program.hook("postAction", async (_root, action) => {
    if (localDelivery(action)) return;
    let top = action;
    while (top.parent && top.parent !== program) top = top.parent;
    const command = top.name();
    // Only the finding's own exit code 1 counts as ok; the exit listener never does, so a crash stays a failure.
    closeCommandEvent(!process.exitCode, takeFinding() && process.exitCode === 1);
    // The daily send runs in a process of its own; the command does not wait for it.
    (await import("./core/telemetry-auto.js")).startDailySend({ command, argv: process.argv.slice(2) });
    // A person at a terminal who has not answered may get the telemetry question (never with --json, help, or completion).
    if (process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) {
      const t = await import("./core/telemetry.js");
      await t.askOnFirstRun(version, { command, argv: process.argv.slice(2) });
    }
  });
}

/** `telemetry record-install`, called by scripts/install.sh once per finished install. Numbers and a boolean only. */
async function recordInstall(options: { ms?: string; ok?: boolean }): Promise<void> {
  const events = await import("./core/events.js");
  const ms = events.parseInstallMs(options.ms);
  if (ms === null) {
    console.error("record-install needs --ms <whole number of milliseconds>");
    process.exitCode = 2;
    return;
  }
  events.recordInstallEvent(ms, options.ok === true);
}

async function telemetrySend(
  t: typeof import("./core/telemetry.js"),
  options: { dryRun?: boolean; auto?: boolean },
): Promise<void> {
  // The detached process a command starts: quiet, and it ends itself.
  if (options.auto) return (await import("./core/telemetry-auto.js")).runAutoSend(version);
  console.log(JSON.stringify(await t.send(version, { dryRun: options.dryRun }), null, 2));
}

function telemetryStatusLine(st: {
  on: boolean;
  reason: string;
  consent: string;
  consentAt?: string;
  keySource: string;
  pending: number;
  lastSend?: string;
  sink?: { kind: string; target?: string; consentSource: string; errorLogs: boolean; tokenSource?: string };
}): string {
  const answered = st.consentAt ? ` (answered ${st.consentAt})` : "";
  return (
    `telemetry: ${st.on ? "on" : "off"} (${st.reason}); consent: ${st.consent}${answered}; key: ${st.keySource}; ` +
    `${st.pending} event(s) pending; last send: ${st.lastSend ?? "never"}${sinkLine(st.sink)}`
  );
}

/** The org sink part of the status line; empty without an org sink policy. Never the token or the URL path. */
function sinkLine(sink: Parameters<typeof telemetryStatusLine>[0]["sink"]): string {
  if (!sink) return "";
  const token = sink.tokenSource ? `; token: ${sink.tokenSource}` : "";
  return (
    `\n  sink: ${sink.kind}${sink.target ? ` ${sink.target}` : ""}; consent source: ${sink.consentSource}; ` +
    `error logs: ${sink.errorLogs ? "on" : "off"}${token}`
  );
}

export function isCliEntrypoint(moduleUrl: string, argvPath = process.argv[1]): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
  } catch {
    return false;
  }
}

// Module entrypoint — only runs when invoked directly via `tsx src/cli.ts`, the
// compiled bin, or an npm-style executable symlink, not when imported by tests.
if (isCliEntrypoint(import.meta.url)) {
  // Every write to stdout and stderr hides a token inside a git URL (src/core/redact-output.ts).
  installOutputRedaction();
  // Catch unhandled promise rejections from async Commander action handlers so the
  // user sees a clean error message rather than a raw Node.js stack dump with an
  // ugly "UnhandledPromiseRejection" header.
  process.on("unhandledRejection", (reason: unknown) => {
    const message = errorMessage(reason);
    console.error(chalk.red(`Error: ${message}`));
    process.exit(1);
  });
  // A synchronous throw would reach Node's own printer, which writes past the redaction above.
  process.on("uncaughtException", (error: unknown) => {
    console.error(chalk.red(`Error: ${errorMessage(error)}`));
    process.exit(1);
  });

  // parseAsync waits for the async action and the async postAction hook.
  void withSourceWarnings(() => buildProgram().parseAsync());
}
