import type { Command } from "commander";
import { showCatalog } from "../catalog/browse.js";
import { printBundles } from "../catalog/bundles.js";
import { showCatalogItem } from "../catalog/show.js";
import { loadCatalog } from "../catalog/types.js";
import { cliMissingArg } from "../core/cli-error.js";

/**
 * Registers `catalog` and its subcommands.
 * Extracted from cli.ts to keep the entry point concise.
 */
export function registerCatalogCommands(program: Command): void {
  const catalogCmd = program
    .command("catalog")
    .description("Browse available skills, MCP servers, rules, CLI tools, and sources")
    .option("--skills", "Show skills only")
    .option("--mcp", "Show MCP servers only")
    .option("--rules", "Show rules only")
    .option("--cli", "Show CLI tools only")
    .option("--sources", "Show skill sources only")
    .option("--bundles", "Show bundles (groups of items that install together)")
    .option("-s, --search <term>", "Filter by keyword")
    .option("--json", "Output as JSON")
    .option("--markdown", "Output as markdown table")
    .option(
      "--include-deprecated",
      "Show entries marked with `deprecated:` in the catalog (default: hidden — see `agentbrew install --help` for sunset behavior)",
    )
    .action(
      async (options: {
        skills?: boolean;
        mcp?: boolean;
        rules?: boolean;
        cli?: boolean;
        sources?: boolean;
        bundles?: boolean;
        search?: string;
        json?: boolean;
        markdown?: boolean;
        includeDeprecated?: boolean;
      }) => {
        if (options.bundles) {
          const catalog = loadCatalog();
          if (options.json) console.log(JSON.stringify({ bundles: catalog.bundles ?? [] }, null, 2));
          else printBundles(catalog);
          return;
        }
        const format = options.json ? ("json" as const) : options.markdown ? ("markdown" as const) : undefined;
        await showCatalog({ ...options, format });
      },
    );

  catalogCmd
    .command("show [name]")
    .description("Show full details for a catalog item (skill, MCP server, or rule)")
    .action(async (name?: string) => {
      if (!name) {
        cliMissingArg("Item name", "agentbrew catalog show <name>", "Run `agentbrew catalog` to see available items.");
        return;
      }
      await showCatalogItem(name);
    });

  catalogCmd
    .command("release-stale <lease-id> <checkout>")
    .description("Verify and release a stale source checkout lease")
    .option("--confirm-git-stopped", "Confirm that all Git processes for the checkout have stopped")
    .action(async (leaseId: string, checkout: string, options: { confirmGitStopped?: boolean }) => {
      if (!options.confirmGitStopped)
        throw new Error("Verify that Git has stopped for this checkout before passing --confirm-git-stopped.");
      const { releaseStaleSourceCheckout } = await import("../catalog/source-checkout-lease.js");
      const { lockPath, archived } = releaseStaleSourceCheckout(leaseId, checkout);
      console.log(
        `Released source checkout lease ${JSON.stringify(lockPath)}. Record kept at ${JSON.stringify(archived)}.`,
      );
    });
}
