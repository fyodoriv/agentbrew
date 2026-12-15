import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../sync/rules-sync.js", () => ({
  loadSharedRules: vi.fn(),
  saveSharedRules: vi.fn(),
}));

const hashStore = vi.hoisted(() => ({ hashes: {} as Record<string, string> }));

vi.mock("./rule-hashes.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./rule-hashes.js")>();
  return {
    ...original,
    readRuleHashes: () => hashStore.hashes,
    recordRuleHash: (name: string, body: string) => {
      hashStore.hashes[name] = original.hashRuleBody(body);
    },
  };
});

vi.mock("../mcp/mcp-setup.js", () => ({
  extractEnvVars: vi.fn(() => []),
  isEnvVarResolved: vi.fn(() => true),
}));

vi.mock("../mcp/mcp-status.js", () => ({
  getSetupInstructions: vi.fn(() => ({})),
}));

vi.mock("../agentfile.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../agentfile.js")>();
  return {
    ...original,
    addToAgentfile: vi.fn(() => true),
    globalAgentfileDir: vi.fn(() => "/mock/config/agentbrew"),
  };
});

vi.mock("../sync/mcp-sync.js", () => ({
  addMcpServer: vi.fn(),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { loadSharedRules, saveSharedRules } from "../sync/rules-sync.js";
import {
  isRuleBlockBoundary,
  refreshOwnedCatalogRuleBlock,
  refreshOwnedCatalogRuleBlockDetailed,
  refreshRecommendedCatalogRules,
} from "./install-other.js";
import { recordRuleHash } from "./rule-hashes.js";
import type { Catalog, CatalogRule } from "./types.js";

const mockLoadSharedRules = vi.mocked(loadSharedRules);
const mockSaveSharedRules = vi.mocked(saveSharedRules);

const sampleRule: CatalogRule = {
  name: "modern-cli-cohort",
  description: "Prefer modern CLI tools",
  category: "shell-tools",
  recommended: true,
  content: "Use fd over find when both installed.",
};

beforeEach(() => {
  vi.clearAllMocks();
  hashStore.hashes = {};
});

describe("refreshOwnedCatalogRuleBlock", () => {
  it("returns not-installed when marker is absent", () => {
    mockLoadSharedRules.mockReturnValue("# Shared rules\n");
    expect(refreshOwnedCatalogRuleBlock(sampleRule)).toBe("not-installed");
    expect(mockSaveSharedRules).not.toHaveBeenCalled();
  });

  it("returns unchanged when catalog body matches installed block", () => {
    mockLoadSharedRules.mockReturnValue(
      "## Catalog rule markers\n\n<!-- rule: modern-cli-cohort -->\nUse fd over find when both installed.\n\n## Pull/fetch latest workflow\n",
    );
    expect(refreshOwnedCatalogRuleBlock(sampleRule)).toBe("unchanged");
    expect(mockSaveSharedRules).not.toHaveBeenCalled();
  });

  it("replaces block content when catalog body changed", () => {
    recordRuleHash("modern-cli-cohort", "Old bulky table here.");
    mockLoadSharedRules.mockReturnValue(
      "## Catalog rule markers\n\n<!-- rule: modern-cli-cohort -->\nOld bulky table here.\n\n## Pull/fetch latest workflow\n",
    );
    expect(refreshOwnedCatalogRuleBlock(sampleRule)).toBe("refreshed");
    expect(mockSaveSharedRules).toHaveBeenCalledOnce();
    const saved = mockSaveSharedRules.mock.calls[0]?.[0] ?? "";
    expect(saved).toContain("Use fd over find when both installed.");
    expect(saved).not.toContain("Old bulky table");
  });
});

// Issue #2007: user sections and an agentfile-rules block after the last
// catalog rule are not part of that rule's block.
const TAIL_AFTER_LAST_RULE = [
  "## My team notes",
  "Keep PRs small.",
  "",
  "<!-- agentfile-rules: ~/apps/demo -->",
  "Run the demo gate.",
  "<!-- /agentfile-rules: ~/apps/demo -->",
  "",
].join("\n");

function sharedRulesWithTail(body: string): string {
  return `## Catalog rule markers\n\n<!-- rule: modern-cli-cohort -->\n${body}\n\n${TAIL_AFTER_LAST_RULE}`;
}

describe("refreshOwnedCatalogRuleBlock — text after the last rule (#2007)", () => {
  it("refreshes an unedited last rule and keeps the text after it byte-identical", () => {
    recordRuleHash("modern-cli-cohort", "Old body.");
    mockLoadSharedRules.mockReturnValue(sharedRulesWithTail("Old body."));

    expect(refreshOwnedCatalogRuleBlock(sampleRule)).toBe("refreshed");
    const saved = mockSaveSharedRules.mock.calls[0]?.[0] ?? "";
    expect(saved).toBe(sharedRulesWithTail("Use fd over find when both installed."));
  });

  it("reports unchanged when only text after the last rule differs from the catalog", () => {
    mockLoadSharedRules.mockReturnValue(sharedRulesWithTail("Use fd over find when both installed."));
    expect(refreshOwnedCatalogRuleBlock(sampleRule)).toBe("unchanged");
    expect(mockSaveSharedRules).not.toHaveBeenCalled();
  });

  it("keeps the text after the last rule on a forced refresh of an edited rule", () => {
    mockLoadSharedRules.mockReturnValue(sharedRulesWithTail("Hand-edited body."));
    const result = refreshOwnedCatalogRuleBlockDetailed(sampleRule, { force: true });
    expect(result.status).toBe("refreshed");
    expect(result.before).toBe("Hand-edited body.");
    const saved = mockSaveSharedRules.mock.calls[0]?.[0] ?? "";
    expect(saved).toBe(sharedRulesWithTail("Use fd over find when both installed."));
  });
});

describe("catalog rule bodies", () => {
  it("never contain a line that ends a rule block (heading or <!-- marker)", () => {
    // Block bounds stop at a heading or `<!--` line (#2007). A catalog body
    // with such a line would be cut short on the next refresh.
    const catalog = yaml.load(readFileSync(join(import.meta.dirname, "..", "catalog.yaml"), "utf-8")) as Catalog;
    const offenders = catalog.rules.filter((rule) =>
      rule.content.split("\n").some((line) => isRuleBlockBoundary(line)),
    );
    expect(offenders.map((rule) => rule.name)).toEqual([]);
  });
});

describe("refreshRecommendedCatalogRules", () => {
  it("refreshes only installed recommended rules with changed bodies", () => {
    recordRuleHash("modern-cli-cohort", "Old body");
    mockLoadSharedRules.mockReturnValue(
      [
        "## Catalog rule markers",
        "<!-- rule: modern-cli-cohort -->",
        "Old body",
        "<!-- rule: minimal-changes -->",
        "Prefer minimal, focused edits over large rewrites.",
        "",
        "## Pull/fetch latest workflow",
      ].join("\n"),
    );

    const rules: CatalogRule[] = [sampleRule];

    const { refreshed, unchanged } = refreshRecommendedCatalogRules(rules);
    expect(refreshed).toEqual(["modern-cli-cohort"]);
    expect(unchanged).toBe(0);
  });
});
