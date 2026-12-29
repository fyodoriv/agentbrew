import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evalMatcher, expectationText, requireTerms, type SkillEval } from "./skill-contract-test-helpers.js";

const skillRoot = join(process.cwd(), "skill-plugins", "dev", "agentbrew-add-mcp");
const skillText = readFileSync(join(skillRoot, "SKILL.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(skillRoot, "evals", "evals.json"), "utf-8")) as {
  skill_name: string;
  evals: SkillEval[];
};
const evalMatching = evalMatcher(evals.evals);

describe("agentbrew-add-mcp skill contract", () => {
  it("pins the OSS catalog versus company plugin routing boundary", () => {
    requireTerms(skillText, [
      "Step 0: Pick the right layer (OSS catalog vs. company plugin)",
      "Wrong layer = future portability bug.",
      "Litmus test",
      /fresh contributor outside the org install \+ use the MCP with no\s+internal credentials/i,
      "OSS-portable",
      "Company plugin",
      "`agentbrew/src/catalog.yaml` (catalog) + `dotfiles/Agentfile.yaml` (activation)",
      "`agentbrew-<org>/mcp/servers.yaml` (declared in `agentbrew-plugin.yaml`)",
      "Never",
      "organization-specific entry",
      "agentbrew/src/catalog.yaml",
      "dotfiles/Agentfile.yaml",
    ]);
  });

  it("keeps public and internal MCP examples on the correct layer", () => {
    requireTerms(skillText, [
      "`context7`, `playwright`, `tasks-mcp`, `mcp-atlassian` (public) → OSS catalog",
      "`acme-jira-mcp`",
      "registry.npmjs.example.com",
      "company plugin",
      "`acme-search-mcp`, `acme-platform-mcp`, `Acme Portal MCP Remote`, `slack-acme`,",
      "acme-google-drive-mcp",
      "Any MCP whose `url:` is `*.api.example.com`",
      "Any MCP whose",
      "package is on",
    ]);
  });

  it("requires catalog-first install and exposes inline install as local-only exploration", () => {
    requireTerms(skillText, [
      "From the catalog (recommended)",
      "agentbrew install jira-mcp",
      "agentbrew install --recommended",
      "agentbrew plugin add <url>@<signed-tag>",
      "agentbrew catalog --mcp",
      "Inline `agentbrew install --command ... --args ... --env ...` is a footgun",
      "bypassing both catalogs",
      "throwaway local exploration",
      "never the right way to ship",
      "promote a local install to a catalog entry",
      "within the same session",
    ]);
  });

  it("documents manual and git-source MCP registration flows", () => {
    requireTerms(skillText, [
      "Add Manually",
      "You need: **name**, **command**, and optionally **args** and **env vars**.",
      'agentbrew mcp add filesystem -c npx -a "-y" "@modelcontextprotocol/server-filesystem" ~/projects',
      "agentbrew mcp add github -u https://api.githubcopilot.com/mcp/ -H 'Authorization=Bearer ${GITHUB_TOKEN}'",
      "prefer `agentbrew install github`",
      "Add from a Git Repo",
      "agentbrew mcp add my-server --git https://github.com/org/my-mcp-server",
      "agentbrew mcp add my-server --git https://github.com/org/my-mcp-server --ref v1.2.0",
      "agentbrew mcp update my-server",
      "`mcp update` follows only a branch pin",
      "Pass `--env KEY` for each env var",
      "With `--yes` or no terminal, a missing value",
      "To move a tag or commit pin, run `mcp add` again with a new `--ref`",
      "~/.config/agentbrew/mcp-repos/<name>",
      "Entrypoint detection checks",
      "package.json",
    ]);
  });

  it("pins sync and verification across native carve-outs and mcpm-managed clients", () => {
    requireTerms(skillText, [
      "Sync & Verify",
      "agentbrew sync",
      "deploys to all detected agents",
      "mcpm ls",
      "Native carve-outs",
      "agentbrew writes the config file directly",
      "mcpm-managed",
      "agentbrew bridges to `mcpm`",
      "Claude Code",
      "Codex",
      "Roo Code",
    ]);
  });

  it("keeps removal on the top-level command and leaves mcpm cleanup to the user", () => {
    requireTerms(skillText, [
      "Remove",
      "agentbrew remove <server>",
      "top-level",
      "auto-detects type",
      "keep a personal entry",
      "checks each wrapper under the file lock",
      "The definition stays in mcpm. Run `mcpm uninstall <name>` when no app uses it.",
    ]);
  });

  it("blocks generated-config edits, hardcoded secrets, untested servers, and unpinned team git installs", () => {
    requireTerms(skillText, [
      "Never edit individual agent configs directly.",
      "Use environment variables for API keys",
      "never hardcode secrets",
      "Test the server works before adding",
      "pin a `--ref` for reproducibility in team setups",
      "Do NOT edit agent MCP configs directly",
      "`~/.claude.json`, `~/.kiro/settings/mcp.json`, etc.",
      "agentbrew overwrites them on sync",
      "Do NOT hardcode API keys or secrets",
      "use `-e KEY` and set the value in your environment",
      "Do NOT add a server without testing it first",
      "silently breaks tool availability in all agents",
      "Do NOT skip `--ref`",
      "unpinned sources break reproducibility",
    ]);
  });

  it("keeps eval metadata spec-valid and scenario-rich", () => {
    expect(evals.skill_name).toBe("agentbrew-add-mcp");
    expect(evals.evals).toHaveLength(7);
    expect(new Set(evals.evals.map((skillEval) => skillEval.id)).size).toBe(evals.evals.length);

    for (const skillEval of evals.evals) {
      expect(skillEval.prompt.trim(), `eval ${skillEval.id} prompt`).not.toBe("");
      expect(skillEval.expected_output.trim(), `eval ${skillEval.id} expected_output`).not.toBe("");
      expect(
        expectationText(skillEval).split("\n").filter(Boolean).length,
        `eval ${skillEval.id} expectations`,
      ).toBeGreaterThanOrEqual(4);
    }
  });

  it("covers removal of a server with an edited entry in one app", () => {
    const removal = evalMatching(/remove testsrv/i);
    requireTerms([removal.prompt, expectationText(removal)].join("\n"), [
      /agentbrew remove testsrv --dry-run/i,
      /`agentbrew remove testsrv`/i,
      /keeps the edited/i,
      /saved record matches/i,
    ]);
  });

  it("covers public install, internal-overlay refusal, git promotion, tag-pin move, and secret-refusal eval scenarios", () => {
    requireTerms(
      [evalMatching(/Context7|live docs/i).prompt, expectationText(evalMatching(/Context7|live docs/i))].join("\n"),
      [/agentbrew install context7/i, /agentbrew sync/i, /status|delegated MCP tool/i, /generated configs directly/i],
    );

    requireTerms(
      [
        evalMatching(/internal Jira MCP|private npm registry|public catalog/i).prompt,
        expectationText(evalMatching(/internal Jira MCP|private npm registry|public catalog/i)),
      ].join("\n"),
      [/litmus test/i, /company-plugin|company plugin/i, /refuses to add|Refuses/i, /plaintext generated config/i],
    );

    requireTerms(
      [
        evalMatching(/GitHub repo as an MCP server|for the team if it works/i).prompt,
        expectationText(evalMatching(/GitHub repo as an MCP server|for the team if it works/i)),
      ].join("\n"),
      [/--git/i, /Tests or probes/i, /--ref|reproducible version/i, /catalog layer/i],
    );

    requireTerms(
      [evalMatching(/pinned to v1\.2\.0/i).prompt, expectationText(evalMatching(/pinned to v1\.2\.0/i))].join("\n"),
      [/--ref v1\.3\.0/i, /not .*`agentbrew mcp update`|`mcp update`.*cannot/i, /verif/i, /by hand/i],
    );

    requireTerms(
      [evalMatching(/API key|secret|token/i).prompt, expectationText(evalMatching(/API key|secret|token/i))].join("\n"),
      [/refuses|Do NOT hardcode/i, /-e KEY|environment/i, /agentbrew mcp add/i, /test|probe/i],
    );
  });
});
