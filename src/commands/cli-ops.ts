import { existsSync, writeFileSync } from "node:fs";
import type { Command } from "commander";
import { contribute } from "../contribute.js";
import { reportFinding } from "../core/events.js";
import { fix } from "../health.js";
import { lint, lintRuleOwnership } from "../lint.js";
import { measureContextBudget } from "../measure/context-budget.js";
import { parseContextBudgetStaleDuration } from "../measure/context-budget-throttle.js";
import { manualChange, weeklyDelivery } from "../measure/delivery.js";
import { collectUsageMetrics, renderUsageShare, renderUsageText } from "../metrics/usage.js";
import { runShare, type ShareResult } from "../metrics/weekly.js";
import { report } from "../report.js";

function resolveStaleDuration(value?: string): { ifStaleMs?: number; error?: string } {
  if (!value) return {};
  try {
    return { ifStaleMs: parseContextBudgetStaleDuration(value) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Registers ops/maintenance commands: fix, lint, measure, metrics, contribute.
 * Extracted from cli.ts to keep the entry point concise.
 */
/** --dry-run wins, --send forces a send, otherwise the saved review state decides. */
function shareDryRunFlag(options: { dryRun?: boolean; send?: boolean }): boolean | undefined {
  if (options.dryRun) return true;
  return options.send ? false : undefined;
}

function printShareResult(result: ShareResult): void {
  if (result.payload.length) console.log(JSON.stringify(result.payload, null, 2));
  for (const bad of result.invalid)
    console.error(`Skipped invalid provider file ${bad.path}: ${bad.errors.join(", ")}`);
  console.log(result.message);
  if (result.dryRun && result.payload.length) console.log("Run it again (or pass --send) to send this payload.");
}

async function warnAboutHookOverlay(): Promise<void> {
  const { overlayManifestPath, resolveManifest } = await import("../hooks/manifest.js");
  if (existsSync(overlayManifestPath())) {
    const { findAgentbrewRepoRoot } = await import("../core/repo-root.js");
    const root = process.env.AGENTBREW_REPO_ROOT ?? findAgentbrewRepoRoot("hooks/manifest.yaml") ?? process.cwd();
    try {
      for (const message of resolveManifest(root).overlayWarnings ?? []) console.warn(message);
    } catch (error) {
      console.warn(error instanceof Error ? error.message : String(error));
    }
  }
}

export function registerOpsCommands(program: Command, version = "unknown"): void {
  program
    .command("doctor")
    .description("Check hook safety, native hook pins and the combined Codex startup skill list")
    .option("--find <name>", "Locate an installed Codex skill by exact name")
    .option("--json", "Print doctor results as JSON")
    .action(async ({ find, json }: { find?: string; json?: boolean }) => {
      const { nativePinWarning } = await import("../hooks/native-pins.js");
      const { defaultDeployDir } = await import("../hooks/deploy.js");
      const warning = nativePinWarning(defaultDeployDir(), "doctor");
      if (warning) console.warn(warning);
      await warnAboutHookOverlay();
      const { doctorCodexSkills } = await import("../measure/codex-skills.js");
      const result = await doctorCodexSkills(find);
      const { checkCodexHookApprovals } = await import("../sync/codex-hook-approvals.js");
      const codexHookApprovals = find === undefined ? await checkCodexHookApprovals() : undefined;
      if (json) console.log(JSON.stringify({ codexSkills: result, codexHookApprovals }));
      else {
        console.log(result.message);
        if (codexHookApprovals) console.log(codexHookApprovals.detail);
      }
      if (!result.ok) reportFinding();
    });

  program
    .command("fix", { hidden: true })
    .description("Repair drift — invoked by auto-sync schedulers (LaunchAgent, cron, systemd)")
    .action(async () => {
      await fix();
    });

  program
    .command("lint")
    .description("Validate all config files (state, Agentfile, MCP configs, rules, skills)")
    .option("--rules-only", "Only check rule ownership: duplicates, conflicts, missing paths, byte budgets")
    .option("--own-content-warns", "Pass when the only errors are in your own files (the installer uses this)")
    .action((options: { rulesOnly?: boolean; ownContentWarns?: boolean }) => {
      const valid = options.rulesOnly
        ? lintRuleOwnership().errors === 0
        : lint({ ownContentWarns: options.ownContentWarns });
      if (!valid) reportFinding();
    });

  const measure = program.command("measure").description("Measure context budgets and local delivery");
  measure
    .command("change <repo> <summary>")
    .description("Record a local tooling change and enable deployment history")
    .option("--ticket <key>", "Ticket for this change")
    .action((repo: string, summary: string, options: { ticket?: string }) => {
      manualChange(repo, summary, options.ticket);
      console.log("Recorded locally.");
    });
  measure
    .command("pr-sync")
    .description("Import your merged PR facts via gh and enable deployment history")
    .option("--host <hostname>", "GitHub host (defaults to GH_HOST or github.com)")
    .option("--ticket-prefix <prefix...>", "Accept only these project keys")
    .action(async (options: { host?: string; ticketPrefix?: string[] }) => {
      const { importDelivery } = await import("../measure/delivery-pr.js");
      console.log(`New merged PRs: ${importDelivery(options.host, options.ticketPrefix)}`);
    });
  measure
    .command("week")
    .description("Show local tooling changes alongside weekly PR totals")
    .option("--owner <login>", "Filter repositories by owner")
    .action((options: { owner?: string }) => {
      console.log(weeklyDelivery(options.owner));
    });

  measure
    .command("context")
    .description(
      "Measure static + runtime context budget; writes ~/.config/agentbrew/metrics/latest.json (and dated history)",
    )
    .option("--json", "Print snapshot JSON to stdout")
    .option("--dry-run", "Collect metrics without writing files")
    .option("--skip-ccusage", "Skip optional ccusage subprocess")
    .option("--quiet", "Skip human summary (for hooks and background capture)")
    .option("--quick", "Static-only fast path: --skip-ccusage --quiet")
    .option("--if-stale <duration>", "Skip when latest.json measuredAt is newer (e.g. 6h, 24h)")
    .action(
      (options: {
        json?: boolean;
        dryRun?: boolean;
        skipCcusage?: boolean;
        quiet?: boolean;
        quick?: boolean;
        ifStale?: string;
      }) => {
        const quick = options.quick ?? process.env.AGENTBREW_MEASURE_SKIP_CCUSAGE === "1";
        const stale = resolveStaleDuration(options.ifStale);
        if (stale.error) {
          console.error(stale.error);
          process.exitCode = 1;
          return;
        }
        const result = measureContextBudget({
          json: options.json,
          dryRun: options.dryRun,
          ...(options.skipCcusage || quick ? { skipCcusage: true } : {}),
          ...(options.quiet || quick ? { quiet: true } : {}),
          ifStaleMs: stale.ifStaleMs,
        });
        if (result.exitCode !== 0) process.exitCode = result.exitCode;
      },
    );

  const metrics = program.command("metrics");
  metrics
    .description("Show local agent time, hook, MCP, and failure-cause metrics; --share writes a privacy-safe snapshot")
    .option("--days <n>", "Days to cover", "7")
    .option("--json", "Print the metrics as JSON")
    .option("--exclude-project <name...>", "Leave these AgentsView projects out of the failure causes")
    .option("--share [file]", "Write an aggregate-only Markdown snapshot to <file> (default: stdout)")
    .action(async (options: { days: string; json?: boolean; share?: string | boolean; excludeProject?: string[] }) => {
      const { days, excludeProject: excludeProjects } = options;
      const skipFailures = Boolean(options.share) && !options.json;
      const usage = await collectUsageMetrics({ days: Number(days), version, excludeProjects, skipFailures });
      if (options.json) {
        console.log(JSON.stringify(usage, null, 2));
      } else if (options.share) {
        const markdown = renderUsageShare(usage);
        if (typeof options.share === "string") {
          writeFileSync(options.share, markdown);
          console.log(`Wrote ${options.share}. Review it, then attach it to an issue or PR.`);
        } else {
          process.stdout.write(markdown);
        }
      } else {
        console.log(renderUsageText(usage));
      }
    });

  metrics
    .command("share")
    .description("Opt-in: send weekly aggregate numbers (no content) to a sink; the first run is a dry run")
    .option("--dry-run", "Print what would leave this machine; send nothing")
    .option("--send", "Send now, even before a reviewed dry run")
    .option("--sink <spec>", "Where to send: dir:<path>, git:<path>, or none (saved)")
    .option("--schedule <when>", "weekly or off: send once a week from the auto-repair scheduler (saved)")
    .action((options: { dryRun?: boolean; send?: boolean; sink?: string; schedule?: string }) => {
      if (options.schedule && options.schedule !== "weekly" && options.schedule !== "off") {
        console.error("--schedule takes weekly or off.");
        process.exitCode = 1;
        return;
      }
      try {
        printShareResult(
          runShare({
            version,
            sink: options.sink,
            schedule: options.schedule as "weekly" | "off" | undefined,
            dryRun: shareDryRunFlag(options),
          }),
        );
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  program
    .command("contribute")
    .description("Open a PR from this branch to the upstream repo (forks it for you when you lack push access)")
    .option("--dry-run", "Print the git and gh steps without running them")
    .option("--title <title>", "PR title (use with --body-file; default: your commit message)")
    .option("--body-file <file>", "PR body file (use with --title)")
    .option("--base <branch>", "Upstream base branch (default: the upstream default branch)")
    .option("--draft", "Open the PR as a draft")
    .action((options: { dryRun?: boolean; title?: string; bodyFile?: string; base?: string; draft?: boolean }) => {
      const result = contribute(options);
      if (!result.ok) {
        console.error(`agentbrew contribute: ${result.error}`);
        process.exitCode = 1;
      }
    });

  program
    .command("report")
    .description("Draft an issue for the tool's repo: scrub private details, show the exact text, post only with --yes")
    .option("--title <title>", "Issue title")
    .option("--body-file <file>", "Markdown draft of the issue body")
    .option("--repo <owner/name>", "Repo to report to (default: the upstream of this checkout)")
    .option("--label <name>", "Label to add to the posted issue (work-blocker: it stops /work on the work Mac)")
    .option("--yes", "Post the issue; pass only after the person read the draft and said yes")
    .option("--dry-run", "Show the checklist and draft; post nothing even with --yes")
    .option("--off", "Stop agents from offering reports on this machine")
    .option("--on", "Let agents offer reports again (they still ask before posting)")
    .action(
      (options: {
        title?: string;
        bodyFile?: string;
        repo?: string;
        label?: string;
        yes?: boolean;
        dryRun?: boolean;
        off?: boolean;
        on?: boolean;
      }) => {
        const result = report(options);
        if (!result.ok) {
          console.error(`agentbrew report: ${result.error}`);
          process.exitCode = 1;
        }
      },
    );
}
