import { resolve } from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import { addSource } from "../add-source.js";
import { addSourceToAgentfile, addToAgentfile, globalAgentfileDir, installToProject } from "../agentfile.js";
import { assertAgentfileReadable } from "../agentfile-readable.js";
import { install, refuseLocalInstall } from "../catalog/install.js";
import {
  isLocalFolderPath,
  isNpxScopedPackage,
  isSourceRepoPath,
  transportOption,
  URL_OPTION_HELP,
} from "../cli-helpers.js";
import { cliError, cliMissingArg } from "../core/cli-error.js";
import { redactUrlCredentials } from "../core/redact-url.js";
import { literalSensitiveHeaders } from "../core/secret-detector.js";
import type { DriftItem } from "../drift.js";
import { listRecordedServer, requireMcpState } from "../mcp/recorded-server.js";
import { syncRules } from "../sync/rules-sync.js";
import { autoSync } from "../sync-runner.js";
import { parseKeyValuePairs } from "../utils.js";

/** Apply an Agentfile and install any declared skills or recommended items. */
export async function applyAgentfileAndInstall(
  agentfilePath: string,
  options?: {
    installRequestedItems?: boolean;
    dryRun?: boolean;
    authoritative?: boolean;
    syncModules?: readonly string[];
    agentfileBaseDir?: string;
    workspaceInputs?: readonly string[];
  },
): Promise<string[]> {
  const { applyAgentfile } = await import("../agentfile.js");
  const resolved = resolve(agentfilePath);
  const installRequestedItems = options?.installRequestedItems ?? true;
  const dryRun = options?.dryRun ?? false;
  const result = applyAgentfile(resolved, {
    authoritative: options?.authoritative ?? true,
    includeSkillInstallReport: installRequestedItems,
    dryRun,
    checksSkillsAfterSync: installRequestedItems && !dryRun,
    ...(options?.syncModules && { syncModules: options.syncModules, scopeAgentfileContent: true }),
    ...(options?.agentfileBaseDir && { agentfileBaseDir: options.agentfileBaseDir }),
    ...(options?.workspaceInputs && { workspaceInputs: options.workspaceInputs }),
  });
  if (!result) {
    console.error(chalk.yellow(`  Agentfile not found: ${resolved}`));
    process.exitCode = 1;
    return [];
  }
  if (!installRequestedItems || dryRun) return [];
  // Install skills declared in the Agentfile
  if (result.skillsToInstall.length > 0) {
    const { install: catalogInstall } = await import("../catalog/install.js");
    for (const skillName of result.skillsToInstall) {
      await catalogInstall(skillName, { skillOnly: true });
    }
  }
  // Install recommended set if requested
  if (result.recommendedRequested) {
    const { install: catalogInstall } = await import("../catalog/install.js");
    await catalogInstall(undefined, { recommended: true });
  }
  // The caller checks these after the sync (#2776).
  return result.requestedSkills ?? [];
}

interface InstallOptions {
  refresh?: boolean;
  recoverRefresh?: boolean;
  recommended?: boolean;
  refreshRules?: boolean;
  yes?: boolean;
  from?: string;
  command?: string;
  args?: string[];
  env?: string[];
  url?: string;
  transport?: string;
  headers?: string[];
  git?: string;
  ref?: string;
  freshRuntime?: boolean;
  dryRun?: boolean;
  project?: boolean;
  local?: boolean;
  global?: boolean;
}

/** Returns true if the user requested a local/project-scoped install. */
function sseForm(options: InstallOptions): { transport?: "sse" } {
  return options.transport === "sse" ? { transport: "sse" } : {};
}

function isLocalInstall(options: InstallOptions): boolean {
  return !!(options.local || options.project);
}

/**
 * The install route that has no project scope yet, if `--local` meets one.
 * `install <name> -- <cmd>` and npx shorthand handle `--local` themselves.
 */
function globalOnlyRoute(name: string | undefined, options: InstallOptions): string | undefined {
  if (options.git) return "an MCP server from --git";
  if (options.command || options.url) return "an MCP server from --command or --url";
  if (options.recommended) return "recommended items";
  if (options.refreshRules) return "rules";
  if (options.from) return "a skill from --from";
  if (name && isSourceRepoPath(name)) return "a source repo";
  if (name && isLocalFolderPath(name)) return "a local folder source";
  return undefined;
}

/** A project Agentfile is often committed, so it takes `${NAME}` references only. */
function refuseLiteralHeaders(headers: Record<string, string>): boolean {
  const names = literalSensitiveHeaders(headers);
  if (names.length === 0) return false;
  for (const name of names) {
    console.error(
      chalk.red(
        `Cannot write header ${name} to a project Agentfile: it holds a literal value. ` +
          `Pass ${name}=\${NAME} and set NAME in your environment.`,
      ),
    );
  }
  process.exitCode = 1;
  return true;
}

/** Handle `install <name> -- <command> [args...]` syntax. Returns true if handled. */
async function handleDashDashInstall(name: string | undefined, options: InstallOptions): Promise<boolean> {
  const dashDashIdx = process.argv.indexOf("--");
  if (dashDashIdx === -1) return false;
  const afterDash = process.argv.slice(dashDashIdx + 1);
  if (afterDash.length === 0 || !name) return false;

  const [serverCommand, ...serverArgs] = afterDash;
  if (options.dryRun) {
    printLegacyDryRun(name, { command: serverCommand, url: options.url }, serverArgs);
    return true;
  }
  const env = options.env ? parseKeyValuePairs(options.env) : {};
  const headers = options.headers ? parseKeyValuePairs(options.headers) : {};
  const { addMcpServer } = await import("../sync/mcp-sync-commands.js");
  if (isLocalInstall(options)) {
    if (refuseLiteralHeaders(headers)) return true;
    const server = {
      name,
      command: serverCommand,
      args: serverArgs,
      env,
      url: options.url,
      ...sseForm(options),
      headers,
    };
    installToProject(process.cwd(), { ...server, source: "user" }, { replace: true });
    return true;
  }
  if (!requireMcpState()) return true;
  assertAgentfileReadable(globalAgentfileDir());
  const adding = addMcpServer(name, serverCommand, serverArgs, env, {
    url: options.url,
    ...sseForm(options),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
  await listRecordedServer(adding, () =>
    addToAgentfile(
      globalAgentfileDir(),
      {
        name,
        command: serverCommand,
        args: serverArgs,
        env,
        url: options.url,
        ...sseForm(options),
        headers,
        source: "user",
      },
      { create: true, replace: true },
    ),
  );
  await autoSync();
  return true;
}

/** Handle `install @scope/package` npx shorthand. Returns true if handled. */
async function handleNpxShorthand(name: string, options: InstallOptions): Promise<boolean> {
  if (!isNpxScopedPackage(name) || options.command || options.url || options.git) return false;

  const shortName = name.split("/").pop() ?? name;
  if (options.dryRun) {
    printLegacyDryRun(shortName, { command: "npx" }, ["-y", name]);
    return true;
  }
  if (isLocalInstall(options)) {
    installToProject(
      process.cwd(),
      { name: shortName, command: "npx", args: ["-y", name], env: {}, source: "user" },
      { replace: true },
    );
    return true;
  }
  const { addMcpServer } = await import("../sync/mcp-sync-commands.js");
  if (!requireMcpState()) return true;
  assertAgentfileReadable(globalAgentfileDir());
  await listRecordedServer(addMcpServer(shortName, "npx", ["-y", name], {}), () =>
    addToAgentfile(
      globalAgentfileDir(),
      { name: shortName, command: "npx", args: ["-y", name], env: {}, source: "user" },
      { create: true, replace: true },
    ),
  );
  await autoSync();
  return true;
}

/**
 * Rebuild the MCP command args when `-y` sat inside `--args`.
 *
 * Commander ends a variadic `--args` list at any known flag. So in
 * `--args --registry <url> -y pkg`, the `-y` becomes the top-level `--yes`
 * and drops out of the MCP args, and `npx` then prompts on every start.
 * The top-level `--yes` has no effect on a `--command` install, so a `-y`
 * after `--args` always belongs to the MCP command. This rebuilds the list
 * from argv: every token after `--args` up to `--` or the next install flag.
 */
function recoverArgsYesFlag(
  argv: string[],
  knownFlags: ReadonlySet<string>,
  parsedArgs: string[],
  passthrough: string[],
): string[] {
  const unchanged = [...parsedArgs, ...passthrough];
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  const head = argv.slice(0, end);
  const start = Math.max(head.lastIndexOf("--args"), head.lastIndexOf("-a"));
  if (start === -1) return unchanged;
  const run: string[] = [];
  for (const [i, token] of head.slice(start + 1).entries()) {
    const isYes = token === "-y" || token === "--yes";
    if (i > 0 && !isYes && knownFlags.has(token)) break;
    run.push(token);
  }
  if (!run.slice(1).some((t) => t === "-y" || t === "--yes")) return unchanged;
  const rest = [...passthrough];
  for (const token of run) {
    const at = rest.indexOf(token);
    if (at !== -1) rest.splice(at, 1);
  }
  return [...run, ...rest];
}

/** Collect the long and short flags of a command, for `recoverArgsYesFlag`. */
function commandFlags(cmd: Command): Set<string> {
  const flags = new Set<string>();
  for (const option of cmd.options) {
    if (option.long) flags.add(option.long);
    if (option.short) flags.add(option.short);
  }
  return flags;
}

/** Resolve the final MCP command args from `--args` plus excess operands. */
function legacyMcpArgs(options: InstallOptions, cmdArgs: string[], knownFlags: ReadonlySet<string>): string[] {
  const parsedArgs = options.args ?? [];
  const passthrough = cmdArgs.slice(1);
  if (!options.yes || parsedArgs.length === 0) return [...parsedArgs, ...passthrough];
  return recoverArgsYesFlag(process.argv, knownFlags, parsedArgs, passthrough);
}

/** Print a dry-run preview for legacy flag install. */
function printLegacyDryRun(name: string | undefined, options: InstallOptions, allArgs: string[]): void {
  console.log(chalk.bold("\nDry run — install\n"));
  const icon = chalk.blue("~");
  if (options.git) {
    console.log(`  ${icon} Would install MCP server from git: ${chalk.cyan(redactUrlCredentials(options.git))}`);
  } else if (options.url) {
    console.log(`  ${icon} Would add MCP server ${chalk.cyan(name ?? "")} (URL: ${redactUrlCredentials(options.url)})`);
  } else {
    const command = redactUrlCredentials(`${options.command} ${allArgs.join(" ")}`);
    console.log(`  ${icon} Would add MCP server ${chalk.cyan(name ?? "")} (${command})`);
  }
  console.log();
}

/** Execute the actual legacy flag install (stdio command or URL). */
async function executeLegacyInstall(name: string, options: InstallOptions, allArgs: string[]): Promise<void> {
  const env = options.env ? parseKeyValuePairs(options.env) : {};
  const headers = options.headers ? parseKeyValuePairs(options.headers) : {};
  const { addMcpServer } = await import("../sync/mcp-sync-commands.js");
  if (!requireMcpState()) return;
  assertAgentfileReadable(globalAgentfileDir());
  const form = sseForm(options);
  const adding = addMcpServer(name, options.command ?? "", allArgs, env, { url: options.url, ...form, headers });
  await listRecordedServer(adding, () =>
    addToAgentfile(
      globalAgentfileDir(),
      { name, command: options.command ?? "", args: allArgs, env, url: options.url, ...form, headers, source: "user" },
      { create: true, replace: true },
    ),
  );
  await autoSync();
}

/** Handle legacy `--command`, `--url`, or `--git` install flags. Returns true if handled. */
async function handleLegacyFlagInstall(
  name: string | undefined,
  options: InstallOptions,
  cmdArgs: string[],
  knownFlags: ReadonlySet<string>,
): Promise<boolean> {
  if (!options.command && !options.url && !options.git) return false;

  if (!name && !options.git) {
    cliMissingArg(
      "Server name",
      "agentbrew install my-server -- npx @my/mcp-pkg",
      "agentbrew install my-server --url https://api.example.com/mcp",
    );
    return true;
  }
  if (options.dryRun) {
    printLegacyDryRun(name, options, legacyMcpArgs(options, cmdArgs, knownFlags));
    return true;
  }
  if (options.git) {
    const { installMcpFromGit } = await import("../mcp/mcp-git.js");
    await installMcpFromGit(options.git, {
      ref: options.ref,
      name: name,
      envPairs: options.env,
      nonInteractive: options.yes,
      freshRuntime: options.freshRuntime,
    });
    return true;
  }
  await executeLegacyInstall(name ?? "", options, legacyMcpArgs(options, cmdArgs, knownFlags));
  return true;
}

/** Add a source, then list it in the Agentfile and sync. A failed source does neither. */
async function addAndListSource(source: string, options: InstallOptions): Promise<void> {
  if (!(await addSource(source, { yes: options.yes }))) {
    process.exitCode = 1;
    return;
  }
  addSourceToAgentfile(globalAgentfileDir(), source);
  await autoSync();
}

/** Handle install of a source repo path (GitHub shorthand or URL). Returns true if handled. */
async function handleSourceRepoInstall(name: string, options: InstallOptions): Promise<boolean> {
  if (!isSourceRepoPath(name)) return false;

  if (options.dryRun) {
    console.log(chalk.bold("\nDry run — install\n"));
    console.log(`  ${chalk.blue("~")} Would add source: ${chalk.cyan(redactUrlCredentials(name))}\n`);
    return true;
  }
  assertAgentfileReadable(globalAgentfileDir());
  await addAndListSource(name, options);
  return true;
}

/** Handle install of a local folder path. Returns true if handled. */
async function handleLocalFolderInstall(name: string, options: InstallOptions): Promise<boolean> {
  if (!isLocalFolderPath(name)) return false;
  // The sync reads `./` from the folder of the Agentfile, so save the folder it means here.
  const source = name.startsWith("./") ? resolve(name) : name;

  if (options.dryRun) {
    console.log(chalk.bold("\nDry run — install\n"));
    console.log(`  ${chalk.blue("~")} Would add local source: ${chalk.cyan(source)}\n`);
    return true;
  }
  assertAgentfileReadable(globalAgentfileDir());
  await addAndListSource(source, options);
  return true;
}

/** Handle `install` with no name: browse, `--recommended`, or `--refresh-rules`. */
async function installWithoutName(options: InstallOptions, installOpts: Parameters<typeof install>[1]): Promise<void> {
  await install(undefined, installOpts);
  // `agentbrew install` with no name and no --recommended is a help-style
  // display (showPopularItems) that mutates nothing. Skip autoSync — it
  // was running a full deploy pipeline every time a user just wanted to
  // browse. `install --recommended` (also no name) still triggers sync.
  // Also skip if install() signalled failure via process.exitCode.
  if (!options.dryRun && options.recommended && !process.exitCode) await autoSync();
  // A rules-only refresh deploys rules alone: a full sync could reinstall
  // recommended items the Agentfile removed.
  if (!options.dryRun && options.refreshRules && !options.recommended && !process.exitCode) await syncRules();
}

/** Core install dispatch — resolves install mode and delegates. */
async function executeInstall(
  name: string | undefined,
  options: InstallOptions,
  cmdArgs: string[],
  knownFlags: ReadonlySet<string>,
): Promise<void> {
  if (options.freshRuntime && !options.git) {
    console.error("--fresh-runtime requires --git; it starts with new cache-local runtime state.");
    process.exitCode = 1;
    return;
  }
  if (await handleDashDashInstall(name, options)) return;
  if (name && (await handleNpxShorthand(name, options))) return;
  const globalOnly = isLocalInstall(options) ? globalOnlyRoute(name, options) : undefined;
  if (globalOnly) {
    refuseLocalInstall(globalOnly);
    return;
  }
  if (await handleLegacyFlagInstall(name, options, cmdArgs, knownFlags)) return;

  const localDir = isLocalInstall(options) ? process.cwd() : undefined;
  const installOpts = {
    recommended: options.recommended,
    refreshRules: options.refreshRules,
    yes: options.yes,
    from: options.from,
    dryRun: options.dryRun,
    local: localDir,
  };

  if (!name) {
    await installWithoutName(options, installOpts);
    return;
  }
  if (await handleSourceRepoInstall(name, options)) return;
  if (await handleLocalFolderInstall(name, options)) return;

  await install(name, installOpts);
  // Skip autoSync if install() signalled failure via process.exitCode (e.g.
  // "'fooskill' not found in catalog or sources"). Without this guard, a
  // typo'd install name triggers a full sync that reinstalls everything —
  // wasteful, and makes it look like the failed install succeeded.
  if (!options.dryRun && !localDir && !process.exitCode) await autoSync();
}

/**
 * Register the `install` command and default (no-command) action on the root program.
 * Extracted from cli.ts to keep each file under 500 lines.
 */
export function registerInstallCommand(program: Command): void {
  program
    .command("install [name]")
    .showHelpAfterError("Put -- before server options. Try agentbrew install srv -- node server.js --port 3000")
    .description("Install a skill, MCP server, rule, source repo, or local folder")
    .option("--refresh", "Refresh one verified managed skill without running sync")
    .option("--recover-refresh", "Verify an interrupted refresh and retain the published copy")
    .option("--recommended", "Install all recommended items")
    .option(
      "--refresh-rules",
      "Replace edited catalog rule blocks; alone it changes rules only, with --recommended it also installs (preview with --dry-run)",
    )
    .option("-y, --yes", "Non-interactive mode")
    .option("--from <source>", "Install from a specific source")
    .option("-c, --command <command>", "Server command (for MCP stdio transport)")
    .option("-a, --args <args...>", "Command arguments (for MCP)")
    .option(
      "-e, --env <pairs...>",
      "Environment variables KEY=VALUE (for MCP; with --git, KEY alone reads $KEY from the environment)",
    )
    .option("-u, --url <url>", URL_OPTION_HELP)
    .addOption(transportOption())
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional shell variable example in help text
    .option("-H, --headers <pairs...>", "HTTP headers KEY=VALUE (for MCP, e.g. Authorization='Bearer ${TOKEN}')")
    .option("--git <url>", "Install MCP server from a git repo URL")
    .option("--ref <ref>", "Git tag, branch, or full commit ID; a tag wins over a same-named branch (used with --git)")
    .option("--fresh-runtime", "With --git, start with new cache-local state; retain the old runtime and copy no data")
    .option("--dry-run", "Preview what would be installed without applying")
    .option("-L, --local", "Install a skill or MCP server to the current project; other kinds exit 1")
    .option("-G, --global", "Install globally (default)")
    .option("-P, --project", "Install to project (alias for --local)", undefined)
    .allowExcessArguments(true)
    .action(async (name: string | undefined, options: InstallOptions, cmd: Command) => {
      if (options.refresh || options.recoverRefresh) {
        if (!name || cmd.args.length !== 1 || Object.keys(options).length !== 1) {
          console.error("Use install <name> with only --refresh or --recover-refresh.");
          process.exitCode = 1;
          return;
        }
        const { targetedRefresh } = await import("../skills/targeted-refresh.js");
        return targetedRefresh(name, !!options.recoverRefresh);
      }
      if (options.transport && !options.url) {
        cliError("--transport names the form of a --url address. Add --url, or remove --transport.");
        return;
      }
      await executeInstall(name, options, cmd.args, commandFlags(cmd));
    })
    .addHelpText(
      "after",
      `
Examples:
  agentbrew install debug             Install a skill from the catalog (global)
  agentbrew install debug --local     Install a skill to the current project only
  agentbrew install context7          Install an MCP server from the catalog
  agentbrew install --recommended     Install all recommended items
  agentbrew install srv -- npx @my/pkg  Add a custom stdio MCP server
  agentbrew install @my/mcp-server    Auto-detect npx package
  agentbrew install srv --url https://api.example.com/mcp  Add an HTTP server
  agentbrew install srv --url https://api.example.com/sse --transport sse  Add an SSE server
  agentbrew install srv --git https://github.com/org/mcp   Install from git
  agentbrew install user/repo         Add a GitHub source repo
  agentbrew install ./local/skills    Add a local folder as skill source

Offline / corporate-proxy environments:
  Run 'agentbrew config set skillInstallMode native' to skip the
  delegated 'npx skills add' subprocess and use the native scanner only.
  See README "Delegated skill install networking" for the 4 failure modes.`,
    );
}

/** Handle unknown command and suggest alternatives. Returns true if handled. */
async function handleUnknownCommand(program: Command, args: string[]): Promise<boolean> {
  if (args.length === 0) return false;
  const unknownCmd = args[0];
  const { formatSuggestion } = await import("../suggest.js");
  const commandNames = program.commands.map((c) => c.name()).filter((n) => n !== "help");
  const suggestion = formatSuggestion(unknownCmd, commandNames);
  console.error(chalk.red(`Unknown command: ${unknownCmd}`));
  if (suggestion) console.log(suggestion);
  console.log(chalk.dim("Run `agentbrew --help` for all commands.\n"));
  process.exitCode = 1;
  return true;
}

/**
 * Render the dashboard's drift section. Partitions drift into repairable
 * (what agentbrew can fix) vs user-added (skills / MCP servers / commands
 * the user authored that agentbrew doesn't track — not bugs, just untracked
 * customizations). Lumping them together produced alarming counts like
 * "Drift: 82 issue(s)" when 81 of them were the user's own work. User-added
 * items are reported separately with a friendlier `agentbrew import` hint.
 * Returns the repairable items for the next-step list, which names each fix.
 */
async function showDashboardDrift(): Promise<DriftItem[]> {
  const { collectDrift, formatDriftSummary } = await import("../drift.js");
  const { syncRepairs } = await import("../drift-fixes.js");
  const drift = collectDrift();
  const userAddedTypes = new Set(["mcp-user-added", "skills-user-added", "commands-user-added"]);
  const userAdded = drift.filter((d) => userAddedTypes.has(d.type));
  const repairable = drift.filter((d) => !userAddedTypes.has(d.type));
  if (repairable.length > 0) {
    const breakdown = formatDriftSummary(repairable);
    const suffix = breakdown ? ` ${breakdown}` : "";
    const fix = repairable.every((d) => syncRepairs(d.type)) ? "run `agentbrew sync` to repair" : "fixes below";
    console.log(chalk.yellow(`  Drift: ${repairable.length} issue(s)${suffix} — ${fix}\n`));
  }
  if (userAdded.length > 0) {
    console.log(
      chalk.dim(`  ${userAdded.length} user-added item(s) not tracked — \`agentbrew import\` to register them\n`),
    );
  }
  return repairable;
}

/** First-run screen when auto-init is off: what is missing and the exact command. Writes nothing. */
function printNotSetUp(): void {
  console.log(chalk.bold("\nagentbrew is not initialized on this machine yet.\n"));
  console.log(`  ${chalk.cyan.bold("Next:")} ${chalk.cyan("agentbrew init")}`);
  console.log(chalk.dim("        Detects your agents, installs the recommended skills and MCP servers,"));
  console.log(chalk.dim("        and schedules drift repair. No downloads: agentbrew init --skip-install"));
  console.log(chalk.dim("  All commands: agentbrew --help\n"));
}

/**
 * Bare `agentbrew`: the one start command. First run in a terminal sets up
 * what is missing (`init`). Later runs print the state, what needs the user,
 * and the exact next command. They never write or use the network.
 */
async function showDashboard(): Promise<void> {
  const { existsSync } = await import("node:fs");
  const { getStatePath, loadState } = await import("../state.js");
  const { status } = await import("../status.js");
  const state = loadState();
  // A state.yaml with no agents (for example from `config set` before init) is not set up yet.
  if (!state || (state.agents?.length ?? 0) === 0) {
    const stateFileExists = existsSync(getStatePath());
    const noAutoInit = process.env.AGENTBREW_NO_AUTO_INIT === "1" || !process.stdout.isTTY;
    if (noAutoInit) {
      printNotSetUp();
      const stateLoadFailed = stateFileExists && process.exitCode !== undefined && process.exitCode !== 0;
      process.exitCode = stateLoadFailed ? process.exitCode : 0;
      return;
    }
    const { init } = await import("../init.js");
    await init();
    return;
  }

  await status();

  const { detectProjectAssets, formatProjectAssets } = await import("../project-detect.js");
  const projectAssets = detectProjectAssets(process.cwd());
  if (projectAssets) {
    console.log(formatProjectAssets(projectAssets));
    console.log();
  }

  const repairable = await showDashboardDrift();

  const { collectDashboardFacts, planNextSteps, printNextSteps } = await import("../next-steps.js");
  printNextSteps(planNextSteps(collectDashboardFacts(state, repairable)));
}

/** Register the default (no-command) action: show status or auto-init. */
export function registerDefaultAction(program: Command): void {
  program.action(async (_options: Record<string, unknown>, cmd: Command) => {
    if (await handleUnknownCommand(program, cmd.args)) return;
    await showDashboard();
  });
}
