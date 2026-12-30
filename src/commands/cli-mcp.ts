import chalk from "chalk";
import type { Command } from "commander";
import { addToAgentfile, globalAgentfileDir } from "../agentfile.js";
import { assertAgentfileReadable } from "../agentfile-readable.js";
import { TRANSPORT_FORMS, URL_OPTION_HELP } from "../cli-helpers.js";
import { cliError, cliMissingArg } from "../core/cli-error.js";
import { buildMcpmClientList } from "../core/mcp-agent-map.js";
import { installMcpFromGit, updateMcpFromGit } from "../mcp/mcp-git.js";
import { runMcpSetup, showMcpStatus } from "../mcp/mcp-setup.js";
import { runProbe } from "../mcp/probe-cli.js";
import { listRecordedServer, requireMcpState } from "../mcp/recorded-server.js";
import { delegateMcpClientEdit, delegateMcpNew } from "../sync/mcp-delegate.js";
import { addMcpServer } from "../sync/mcp-sync.js";
import { parseKeyValuePairs } from "../utils.js";

interface McpAddOptions {
  command?: string;
  args?: string[];
  env?: string[];
  url?: string;
  transport?: string;
  headers?: string[];
  git?: string;
  ref?: string;
  name?: string;
  yes?: boolean;
  freshRuntime?: boolean;
}

interface CustomAddBridgeInput {
  detectedAgents: string[];
  serverName: string;
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  url: string | undefined;
  headers: Record<string, string>;
}

/**
 * Bridge `agentbrew mcp add <custom>` to mcpm for the MCP_INTERSECTION_AGENTS mcpm intersection.
 *
 * Slice 3 of `bridge-mcp-sync-to-mcpm-for-intersection`. After slice 4a
 * skipped intersection clients during native sync, custom servers
 * registered via `mcp add` (which call `addMcpServer`) never reached
 * claude-code / codex etc. The catalog path (PR #857) bridges
 * via `mcpm install` (registry resolution); this slice complements it
 * for user-defined servers that aren't in mcpm's registry by running
 * `mcpm new` (manual config) followed by `mcpm client edit --add-server`
 * per intersection client.
 *
 * Failures are non-fatal — agentbrew state is authoritative; mcpm-side
 * errors fall through to a soft skip.
 */
function bridgeCustomAddToMcpm({ detectedAgents, ...input }: CustomAddBridgeInput): void {
  if (detectedAgents.length === 0) return;

  // Short-circuit when no intersection clients are detected — native
  // sync handles carve-outs, no point spawning mcpm just to log nothing.
  const { clients } = buildMcpmClientList(detectedAgents);
  if (clients.length === 0) return;

  const newResult = delegateMcpNew(input);
  if (!newResult.ok) {
    // mcpm new can fail when the server already exists with a
    // conflicting config and --force can't reconcile, or when mcpm
    // isn't on PATH. Either way: agentbrew state is authoritative,
    // surface a soft note so the user knows intersection clients
    // won't see the server until they reconcile mcpm manually.
    return;
  }

  const editResult = delegateMcpClientEdit({ serverName: input.serverName, agents: detectedAgents });
  if (editResult.ok && editResult.perClient.length > 0) {
    const clientNames = editResult.perClient.map((r) => r.client).join(", ");
    console.log(chalk.dim(`  Wrote mcpm client configs for: ${clientNames}.`));
  }
}

/**
 * `mcp add` passes unknown options on to the server, and a local server can have its own `--transport`.
 * So the option is not registered: it is read from the passed-on words only next to `--url`.
 */
function takeTransport(args: readonly string[]): { transport: string | undefined; rest: string[] } {
  let transport: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--transport") transport = args[++i] ?? "";
    else if (args[i].startsWith("--transport=")) transport = args[i].slice("--transport=".length);
    else rest.push(args[i]);
  }
  return { transport, rest };
}

/** Validate inputs and add an MCP server via stdio or remote URL. */
async function addMcpServerFromFlags(
  name: string,
  options: McpAddOptions,
  cmdArgs: string[],
  autoSync: () => Promise<unknown>,
): Promise<void> {
  if (!options.command && !options.url) {
    cliError(
      "Either --command, --url, or --git is required.",
      "stdio:  agentbrew mcp add my-server -c npx -a arg1 arg2",
      "flags:  agentbrew mcp add my-server -c npx -- --registry https://r/ -y @pkg",
      "remote: agentbrew mcp add my-server --url https://example.com/mcp",
      "git:    agentbrew mcp add my-server --git https://github.com/org/my-mcp",
    );
    return;
  }
  if (options.transport !== undefined && !TRANSPORT_FORMS.includes(options.transport)) {
    cliError(`--transport "${options.transport}" is not a form of a --url address. Use http, sse or streamable-http.`);
    return;
  }
  const form = options.transport === "sse" ? ({ transport: "sse" } as const) : {};
  const env = options.env ? parseKeyValuePairs(options.env) : {};
  const headers = options.headers ? parseKeyValuePairs(options.headers) : {};
  // Collect args passed after `--` to support flag-like server args (e.g. -y, --registry).
  // cmdArgs contains [name, ...passthroughArgs] so we skip the first element.
  const passthroughArgs = cmdArgs.slice(1);
  const allArgs = [...(options.args ?? []), ...passthroughArgs];
  const state = requireMcpState();
  if (!state) return;
  assertAgentfileReadable(globalAgentfileDir());
  const adding = addMcpServer(name, options.command ?? "", allArgs, env, {
    url: options.url,
    ...form,
    headers,
  });
  // The next sync reads the Agentfile and drops what it does not list. Without
  // one nothing is dropped, so none is created here.
  const server = { name, command: options.command ?? "", args: allArgs, env, url: options.url, ...form, headers };
  await listRecordedServer(adding, () =>
    addToAgentfile(globalAgentfileDir(), { ...server, source: "user" }, { replace: true }),
  );

  // Bridge to mcpm for the MCP_INTERSECTION_AGENTS mcpm intersection (best-effort).
  // Slice 3 of `bridge-mcp-sync-to-mcpm-for-intersection`.
  // MCPM has no SSE form, so sync writes such a server into each agent.
  if (!form.transport)
    bridgeCustomAddToMcpm({
      detectedAgents: state.agents.filter((a) => a.detected).map((a) => a.name),
      serverName: name,
      command: options.command ?? "",
      args: allArgs,
      env,
      url: options.url,
      headers,
    });

  await autoSync();
}

/**
 * Visible in the "Advanced" help group (not hidden) per
 * `harden-user-story-cli-reference-invariant`: user-story 03
 * (`docs/user-stories/03-add-mcp-server.md`) documents `agentbrew mcp update`
 * as a user-facing command, and `agentbrew mcp add` is documented across
 * `skill-plugins/dev/agentbrew-add-mcp/SKILL.md` and others. The description
 * still tells users the top-level path is preferred; visibility just stops
 * lying about the docs.
 */
export function registerMcpCommands(program: Command, autoSync: () => Promise<unknown>): void {
  const mcp = program
    .command("mcp")
    .description("Manage MCP servers (use top-level `install` / `setup` / `status` instead when possible)");

  mcp
    .command("add [name]")
    .description("Add an MCP server (use `agentbrew install` instead)")
    .option("-c, --command <command>", "Server command (for stdio transport)")
    .option("-a, --args <args...>", "Command arguments")
    .option(
      "-e, --env <pairs...>",
      "Environment variables (KEY=VALUE; with --git, KEY alone reads $KEY from the environment)",
    )
    .option("-u, --url <url>", URL_OPTION_HELP)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional shell variable example in help text
    .option("-H, --headers <pairs...>", "HTTP headers for auth (KEY=VALUE, e.g. Authorization='Bearer ${TOKEN}')")
    .option("--git <url>", "Install from a git repo URL (clones, builds, and auto-detects entrypoint)")
    .option("--fresh-runtime", "With --git, start with new cache-local state; retain the old runtime and copy no data")
    .option(
      "--ref <ref>",
      "Git tag, branch, or full commit ID to pin; a tag wins over a same-named branch (used with --git)",
    )
    .option("-n, --name <name>", "Override the server name derived from the git repo URL (used with --git)")
    // Long form only: a short -y belongs to the server's own args (`-c npx -y pkg`).
    .option(
      "--yes",
      "Never prompt: with --git, a missing env var fails with its name (a server's own --yes goes after --)",
    )
    .allowUnknownOption()
    .allowExcessArguments(true)
    .addHelpText(
      "after",
      "\nWith --url:\n  --transport <form>  http (default), sse or streamable-http; apps that do not accept sse are skipped and named\nWithout --url, --transport goes to the server.",
    )
    .action(async (name: string | undefined, options: McpAddOptions, cmd: { args: string[] }) => {
      let words = cmd.args;
      if (options.url && !options.git) {
        const taken = takeTransport(words);
        options.transport = taken.transport;
        words = taken.rest;
        // The name is the first word left: `--transport sse` can stand before it.
        name = words[0];
      }
      if (options.freshRuntime && !options.git) {
        cliError("--fresh-runtime requires --git; it starts with new cache-local runtime state.");
        return;
      }
      if (!name && !options.git) {
        cliMissingArg(
          "Server name",
          "agentbrew install <name> -c <command> -a <args>",
          "Or: agentbrew install <name> --git <url>",
          "Or: agentbrew install <name> --url <url>",
        );
        return;
      }
      // Git-based install path
      if (options.git) {
        await installMcpFromGit(options.git, {
          ref: options.ref,
          name: options.name ?? name,
          envPairs: options.env,
          nonInteractive: options.yes,
          freshRuntime: options.freshRuntime,
        });
        return;
      }

      await addMcpServerFromFlags(name ?? "", options, words, autoSync);
    });

  mcp
    .command("update [name]")
    .description("Build the saved branch in a fresh runtime directory and re-sync")
    .option("--fresh-runtime", "Start with new cache-local state; retain the old runtime and copy no data")
    .action(async (name: string | undefined, options: { freshRuntime?: boolean }) => {
      if (!name) {
        cliMissingArg(
          "Server name",
          "agentbrew mcp update <name>",
          "Run `agentbrew status` to see git-installed servers.",
        );
        return;
      }
      await updateMcpFromGit(name, { freshRuntime: options.freshRuntime });
    });

  // `mcp sync` was deleted in the 2026-05-03 hidden-CLI audit
  // (`simplify-cli-surface-audit-hidden-commands`). It was a bare-bones
  // wrapper over `syncMcpServers()` with zero docs/skill-plugins
  // references. The visible `agentbrew sync --only mcp` runs the same
  // module through the full pipeline (with --dry-run, --verbose,
  // --no-prune support that `mcp sync` never exposed).

  mcp
    .command("status")
    .description("Show which MCP servers are ready, misconfigured, or missing env vars")
    .option("--all", "Include available but not-installed servers")
    .option("--json", "Output as JSON")
    .action((options: { all?: boolean; json?: boolean }) => {
      showMcpStatus(options);
    });

  mcp
    .command("setup [server]")
    .description("Interactive wizard to configure env vars for MCP servers")
    .option("--no-install", "Skip offering to install new servers")
    .option("--all", "Configure all missing env vars across all servers in one pass")
    .option("--env <pairs...>", "Non-interactive: set env vars as KEY=VAL pairs")
    .action(async (server: string | undefined, options: { install?: boolean; all?: boolean; env?: string[] }) => {
      if (!requireMcpState()) return;
      await runMcpSetup({ server, installMissing: options.install, all: options.all, env: options.env });
      await autoSync();
    });

  mcp
    .command("probe [server]")
    .description(
      "Smoke-test every configured MCP server by spawning it, sending initialize + tools/list, and reporting health",
    )
    .option("--agent <agent>", "Probe only this agent's MCP config (e.g. kiro, claude-code)")
    .option("--deep", "Add a per-MCP tools/call smoke test (catches token-scope issues like the github 401)")
    .option("--json", "Emit machine-readable JSON instead of a table")
    .option("--timeout <ms>", "Override per-server probe timeout in ms (default 12000 fast, 30000 --deep)")
    .action(
      async (
        server: string | undefined,
        options: { agent?: string; deep?: boolean; json?: boolean; timeout?: string },
      ) => {
        const exitCode = await runProbe({
          serverFilter: server,
          agentFilter: options.agent,
          deep: options.deep,
          json: options.json,
          timeoutMs: options.timeout ? Number.parseInt(options.timeout, 10) : undefined,
        });
        process.exit(exitCode);
      },
    );
}
