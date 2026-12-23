import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCatalog } from "../catalog/types.js";
import {
  matchesCatalogPinnedLaunch,
  pinCatalogLaunches,
  pinsFromCatalog,
  sweepOneJsonConfigForCatalogPins,
  sweepOneTomlConfigForCatalogPins,
  sweepOneYamlConfigForCatalogPins,
} from "./catalog-pin-sweep.js";

describe("pinsFromCatalog", () => {
  it("pins every npx server whose catalog args name an exact version", () => {
    const pins = pinsFromCatalog([
      {
        name: "tasks-mcp",
        description: "",
        category: "x",
        recommended: true,
        command: "npx",
        args: ["-y", "tasks-mcp@0.10.2"],
      },
      {
        name: "other",
        description: "",
        category: "x",
        recommended: false,
        command: "npx",
        args: ["-y", "@acme/other-mcp@1.2.3-beta.1"],
      },
      {
        name: "floating",
        description: "",
        category: "x",
        recommended: false,
        command: "npx",
        args: ["-y", "floating-mcp@latest"],
      },
      { name: "bare", description: "", category: "x", recommended: false, command: "npx", args: ["-y", "bare-mcp"] },
      { name: "remote", description: "", category: "x", recommended: false, url: "https://x.example.com/mcp" },
    ]);
    expect(pins.map((p) => [p.serverName, p.packageName])).toEqual([
      ["tasks-mcp", "tasks-mcp"],
      ["other", "@acme/other-mcp"],
    ]);
  });
});

/** A version newer than the catalog's tasks-mcp pin, whatever that pin is. */
const NEWER = (() => {
  const pin = pinsFromCatalog(loadCatalog().mcp_servers).find((p) => p.serverName === "tasks-mcp");
  const version = pin?.version ?? "0.0.0";
  const [major = "0"] = version.split(".");
  return `${Number(major) + 1}.0.0`;
})();

function playwrightCatalogPackage(): string {
  const packageArg = loadCatalog().mcp_servers.find(({ name }) => name === "playwright")?.args?.[1];
  if (!packageArg) throw new Error("Missing Playwright package in the catalog");
  expect(packageArg).toMatch(/^@playwright\/mcp@\d+\.\d+\.\d+/u);
  return packageArg;
}

describe("sweepOneJsonConfigForCatalogPins", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "catalog-pin-sweep-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function write(relativePath: string, content: unknown): string {
    const fullPath = join(tmp, relativePath);
    writeFileSync(fullPath, JSON.stringify(content, null, 2));
    return fullPath;
  }

  function writeText(relativePath: string, content: string): string {
    const fullPath = join(tmp, relativePath);
    writeFileSync(fullPath, content);
    return fullPath;
  }

  function read(fullPath: string): unknown {
    return JSON.parse(readFileSync(fullPath, "utf-8"));
  }

  it("pins per-project tasks-mcp entries that still use @latest", () => {
    const path = write("claude.json", {
      projects: {
        "/Users/alice/repo": {
          mcpServers: {
            "tasks-mcp": {
              command: "npx",
              args: ["-y", "tasks-mcp@latest"],
            },
          },
        },
      },
    });
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", false);
    expect(result.fixedCount).toBe(1);
    expect(result.findings[0].path).toBe("projects./Users/alice/repo.mcpServers.tasks-mcp");
    const after = read(path) as {
      projects: Record<string, { mcpServers: { "tasks-mcp": { args: string[] } } }>;
    };
    expect(after.projects["/Users/alice/repo"].mcpServers["tasks-mcp"].args).toEqual(["-y", "tasks-mcp@0.10.2"]);
  });

  it("dryRun reports floating tasks-mcp entries without writing", () => {
    const original = {
      mcpServers: {
        "tasks-mcp": {
          command: "npx",
          args: ["-y", "tasks-mcp@latest"],
        },
      },
    };
    const path = write("dry-run.json", original);
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", true);
    expect(result.fixedCount).toBe(0);
    expect(result.findings).toHaveLength(1);
    expect(read(path)).toEqual(original);
  });

  it("raises an exact pin older than the catalog's to the catalog version", () => {
    // tasks-mcp 0.5.0's list_tasks walks the whole home folder (11 s, 1.1 MB);
    // a stale exact pin kept it in VS Code settings forever.
    const path = write("old-pin.json", {
      mcpServers: { "tasks-mcp": { command: "npx", args: ["-y", "tasks-mcp@0.5.0"] } },
    });
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", false);
    expect(result.fixedCount).toBe(1);
    const after = read(path) as { mcpServers: { "tasks-mcp": { args: string[] } } };
    expect(after.mcpServers["tasks-mcp"].args).toEqual(["-y", "tasks-mcp@0.10.2"]);
  });

  it("keeps an exact pin newer than the catalog's", () => {
    // Read from the live catalog, so this case stays newer when the pin moves.
    const original = { mcpServers: { "tasks-mcp": { command: "npx", args: ["-y", `tasks-mcp@${NEWER}`] } } };
    const path = write("new-pin.json", original);
    expect(sweepOneJsonConfigForCatalogPins(path, "mcpServers", false)).toEqual({ fixedCount: 0, findings: [] });
    expect(read(path)).toEqual(original);
  });

  it("leaves catalog-pinned tasks-mcp entries unchanged", () => {
    const original = {
      mcpServers: {
        "tasks-mcp": {
          command: "npx",
          args: ["-y", "tasks-mcp@0.10.2"],
        },
      },
    };
    const path = write("clean.json", original);
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", false);
    expect(result).toEqual({ fixedCount: 0, findings: [] });
    expect(read(path)).toEqual(original);
  });

  it("does not touch unrelated npx servers that use @latest", () => {
    const original = {
      mcpServers: {
        unrelated: {
          command: "npx",
          args: ["-y", "unrelated-example@latest"],
        },
      },
    };
    const path = write("unrelated.json", original);
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", false);
    expect(result).toEqual({ fixedCount: 0, findings: [] });
    expect(read(path)).toEqual(original);
  });

  it("preserves a custom remote endpoint and flags during a package upgrade", () => {
    const args = ["-y", "mcp-remote@latest", "https://example.com/mcp", "--transport", "http-only"];
    const path = write("remote.json", { mcpServers: { custom: { command: "npx", args } } });
    const result = sweepOneJsonConfigForCatalogPins(path, "mcpServers", false);
    expect(result.findings[0].to).toMatch(/^mcp-remote@\d/u);
    expect(read(path)).toEqual({
      mcpServers: { custom: { command: "npx", args: ["-y", result.findings[0].to, ...args.slice(2)] } },
    });
  });

  it("pins goose yaml tasks-mcp entries", () => {
    const path = writeText(
      "goose.yaml",
      [
        "extensions:",
        "  tasks-mcp:",
        "    name: tasks-mcp",
        "    type: stdio",
        "    cmd: npx",
        "    args:",
        "      - '-y'",
        "      - tasks-mcp@latest",
        "",
      ].join("\n"),
    );
    const result = sweepOneYamlConfigForCatalogPins(path, "extensions", false);
    expect(result.fixedCount).toBe(1);
    expect(readFileSync(path, "utf-8")).toContain("tasks-mcp@0.10.2");
  });

  it("raises an old exact pin in codex toml", () => {
    const path = writeText(
      "old.toml",
      ["[mcpServers.tasks-mcp]", 'command = "npx"', 'args = ["-y", "tasks-mcp@0.5.0"]', ""].join("\n"),
    );
    const result = sweepOneTomlConfigForCatalogPins(path, "mcpServers", false);
    expect(result.fixedCount).toBe(1);
    expect(readFileSync(path, "utf-8")).toContain('"tasks-mcp@0.10.2"');
  });

  it("pins just the package string in Codex TOML", () => {
    const before = [
      "# Keep the npx launch settings.",
      '[mcpServers."tasks-mcp"] # Keep this heading.',
      'command = "npx" # Keep this launcher.',
      "args = [",
      '    "-y",',
      "    'tasks-mcp@latest', # Keep this argument comment.",
      '    "--example",',
      "]",
      "",
      "[mcpServers.unrelated]",
      'command = "npx"',
      'args = ["-y", "unrelated-example@latest"]',
      "",
    ].join("\r\n");
    const path = writeText("config.toml", before);
    const result = sweepOneTomlConfigForCatalogPins(path, "mcpServers", false);
    const after = readFileSync(path, "utf-8");
    expect(result.fixedCount).toBe(1);
    expect(after).toBe(before.replace("tasks-mcp@latest", "tasks-mcp@0.10.2"));
  });

  it.each([
    ["positional", ["exec", "--yes", "--"], ["--isolated"]],
    ["inline package", ["exec", "--package="], ["--", "playwright-mcp", "--isolated"]],
    ["separate package", ["--yes", "exec", "--package"], ["--", "playwright-mcp", "--isolated"]],
    ["x alias", ["x", "--package="], ["--", "playwright-mcp", "--isolated"]],
  ])("pins the npm exec %s launch without changing the command or its arguments", (_, prefix, suffix) => {
    const floating = "@playwright/mcp@latest";
    const catalogPackage = playwrightCatalogPackage();
    const selectors = (pkg: string) =>
      prefix.at(-1) === "--package=" ? [...prefix.slice(0, -1), `--package=${pkg}`] : [...prefix, pkg];
    const args = [...selectors(floating), ...suffix, "--package=@playwright/mcp@latest"];
    const pinnedArgs = [...selectors(catalogPackage), ...suffix, "--package=@playwright/mcp@latest"];
    const server = { name: "playwright", command: "npm", args, env: {}, source: "agentfile" };
    const path = writeText(
      "config.toml",
      [
        "[mcp_servers.playwright]",
        'command = "npm"',
        `args = ${JSON.stringify(args)}`,
        "[mcp_servers.other]",
        'command = "npm"',
        'args = ["exec", "--", "other-mcp@latest"]',
        "",
      ].join("\n"),
    );
    const preview = sweepOneTomlConfigForCatalogPins(path, "mcp_servers", true);
    expect(preview.fixedCount).toBe(0);
    expect(preview.findings).toHaveLength(1);
    expect(readFileSync(path, "utf-8")).toContain(JSON.stringify(args));
    const result = sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false);
    expect(result.fixedCount).toBe(1);
    const after = readFileSync(path, "utf-8");
    expect(parseToml(after)).toMatchObject({
      mcp_servers: {
        playwright: {
          command: "npm",
          args: pinnedArgs,
        },
      },
    });
    expect(after).toContain('args = ["exec", "--", "other-mcp@latest"]');
    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).findings).toEqual([]);
    expect(pinCatalogLaunches([server])).toEqual([{ ...server, args: pinnedArgs }]);
    expect(matchesCatalogPinnedLaunch(server.command, args, pinnedArgs)).toBe(true);
  });

  it("pins repeatable npm exec package options in a single sweep", () => {
    const before = [
      "[mcp_servers.playwright]",
      'command = "npm"',
      'args = ["exec", "--package=other@latest", "--package=@playwright/mcp@latest", "--package", "tasks-mcp@latest",',
      '  "--", "playwright-mcp", "tasks-mcp@latest"] # Keep the command args.',
      "",
    ].join("\n");
    const path = writeText("multiple.toml", before);

    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).fixedCount).toBe(2);
    expect(readFileSync(path, "utf-8")).toBe(
      before
        .replace("--package=@playwright/mcp@latest", `--package=${playwrightCatalogPackage()}`)
        .replace("tasks-mcp@latest", "tasks-mcp@0.10.2"),
    );
    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).fixedCount).toBe(0);
  });

  it("pins npm exec with a leading yes flag and preserves the argument separator", () => {
    const path = writeText(
      "config.toml",
      [
        "[mcp_servers.tasks-mcp]",
        'command = "npm"',
        'args = ["--yes", "exec", "--", "tasks-mcp@latest", "--package=server-option"]',
        "",
      ].join("\n"),
    );

    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false)).toEqual({
      fixedCount: 1,
      findings: [{ path: "mcp_servers.tasks-mcp", from: "tasks-mcp@latest", to: "tasks-mcp@0.10.2" }],
    });
    expect(parseToml(readFileSync(path, "utf-8"))).toEqual({
      mcp_servers: {
        "tasks-mcp": { command: "npm", args: ["--yes", "exec", "--", "tasks-mcp@0.10.2", "--package=server-option"] },
      },
    });
  });

  it.each([
    { options: ["--loglevel=warn"] },
    { options: ["--loglevel", "warn", "--yes"] },
    { options: ["--prefix", "exec", "--loglevel=warn"] },
  ])("pins npm exec after global options $options", ({ options }) => {
    const before = [
      "[mcp_servers.tasks-mcp]",
      'command = "npm"',
      `args = ${JSON.stringify([...options, "exec", "--", "tasks-mcp@latest", "tasks-mcp@latest"])}`,
      "",
    ].join("\n");
    const path = writeText("options.toml", before);

    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).fixedCount).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe(before.replace("tasks-mcp@latest", "tasks-mcp@0.10.2"));
  });

  it("pins the positional package after a value for --allow-scripts", () => {
    const before = `[mcp_servers.tasks-mcp]\ncommand = "npm"\nargs = ["exec", "--allow-scripts", "tasks-mcp", "--", "tasks-mcp@latest"]\n`;
    const path = writeText("options.toml", before);
    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).fixedCount).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe(before.replace("tasks-mcp@latest", "tasks-mcp@0.10.2"));
  });

  it.each([
    { args: ["--loglevel=warn", "run", "exec", "tasks-mcp@latest"] },
    { args: ["exec", "--package=other-package", "--", "tasks-mcp@latest"] },
    { args: ["--loglevel=warn", "exec", "tasks-mcp@latest", "--package=other-package"] },
    { args: ["exec", "tasks-mcp@latest", "--package", "other-package", "--", "--example"] },
    { args: ["exec", "--call", "tasks-mcp@latest"] },
    { args: ["exec", "--package=tasks-mcp@latest", "--package", `tasks-mcp@${NEWER}`, "--", "tasks-mcp"] },
    { args: ["--", "exec", "tasks-mcp@latest"] },
  ])("leaves npm launch args unchanged for $args", ({ args }) => {
    const before = `[mcp_servers.tasks-mcp]\ncommand = "npm"\nargs = ${JSON.stringify(args)}\n`;
    const path = writeText("options.toml", before);
    expect(sweepOneTomlConfigForCatalogPins(path, "mcp_servers", false).findings).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe(before);
  });
});
