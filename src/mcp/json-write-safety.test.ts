import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentConfig } from "../types.js";
import { parseJsonc } from "../utils.js";
import { JsonAdapter } from "./adapters.js";
import { sweepOneJsonConfigForCatalogPins } from "./catalog-pin-sweep.js";
import { repairOneMcpConfig } from "./endpoint-repair.js";
import { reconcileIntersectionClientEntries, sweepMcpmHygiene } from "./mcpm-hygiene.js";
import { writeOpencodeProviderConfig } from "./opencode-bootstrap.js";
import { sweepOneJsonConfigForPlaywrightIsolated } from "./playwright-isolated-sweep.js";
import { sweepOneJsonConfig } from "./resilient-sweep.js";

const malformed = Buffer.from('{"a":1,}\n');
const mcpKey = "mcpServers";

function writeMalformed(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, malformed);
}

function agentWithConfig(path: string): AgentConfig {
  return { name: "claude-code", detected: true, skillsDir: join(homedir(), "skills"), mcpConfig: path };
}

it("OpenCode bootstrap preserves malformed JSON and names the file", () => {
  const path = join(homedir(), ".config", "opencode", "opencode.json");
  writeMalformed(path);

  expect.soft(() => writeOpencodeProviderConfig("test-model")).toThrow(path);
  expect(readFileSync(path)).toEqual(malformed);
});

const sweeps: Record<string, (path: string) => unknown> = {
  "resilient placeholders": (path) => sweepOneJsonConfig(path, mcpKey, false),
  "mcpm hygiene": (path) => sweepMcpmHygiene({ agentDefinitions: [agentWithConfig(path)] }),
  "catalog pinning": (path) => sweepOneJsonConfigForCatalogPins(path, mcpKey, false),
  "Playwright isolation": (path) => sweepOneJsonConfigForPlaywrightIsolated(path, mcpKey, false),
  "endpoint repair": (path) => repairOneMcpConfig(path, mcpKey, { dryRun: false, stateServerNames: new Set() }),
};

it.each(Object.entries(sweeps))("%s preserves malformed JSON and names the file", (_name, sweep) => {
  const path = join(homedir(), "mcp.json");
  writeMalformed(path);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    sweep(path);

    expect(readFileSync(path)).toEqual(malformed);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } finally {
    warn.mockRestore();
  }
});

it("mcpm reconciliation skips an unreadable client instead of treating it as empty", () => {
  const path = join(homedir(), "client.json");
  writeMalformed(path);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const server = { name: "sample", command: "test-command", args: [], env: {}, source: "test" };
    const agent = agentWithConfig(path);

    expect(reconcileIntersectionClientEntries([agent], [agent.name], [server], { prune: true })).toEqual(new Set());
    expect(readFileSync(path)).toEqual(malformed);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } finally {
    warn.mockRestore();
  }
});

const commented = `// Servers on this computer
{
  "mcpServers": {
    "kept": { "command": "kept" }, // why this one stays
    // why the next one is here
    "old": {
      "command": "old"
    } /* note at the end */
  }
}
`;
const comments = [
  "// Servers on this computer",
  "// why this one stays",
  "// why the next one is here",
  "/* note at the end */",
];

it.each<[string, Record<string, Record<string, unknown>>]>([
  ["adds", { kept: { command: "kept" }, old: { command: "old" }, added: { command: "new" } }],
  ["changes", { kept: { command: "changed" }, old: { command: "old" } }],
  ["removes the last", { kept: { command: "kept" } }],
  ["removes the first", { old: { command: "old" } }],
  ["removes every", {}],
])("a sync that %s server keeps every comment (#3051)", (_name, entries) => {
  const path = join(homedir(), "commented.json");
  writeFileSync(path, commented);

  const adapter = new JsonAdapter();
  const removed = ["old", "kept"].filter((name) => !Object.hasOwn(entries, name));
  if (!removed.length) adapter.writeEntries(path, entries, mcpKey);
  for (const name of removed) {
    expect(adapter.removeServer(path, name, mcpKey, (entry) => entry.command === name)).toBe(true);
  }

  const text = readFileSync(path, "utf-8");
  for (const comment of comments) expect(text).toContain(comment);
  expect(parseJsonc(text)).toEqual({ mcpServers: entries });
});

it("a first server goes into an empty block without removing its comment (#3051)", () => {
  const path = join(homedir(), "empty-block.json");
  writeFileSync(path, '{\n  "mcpServers": {\n    // add servers here\n  }\n}\n');

  new JsonAdapter().writeEntries(path, { added: { command: "new" } }, mcpKey);

  const text = readFileSync(path, "utf-8");
  expect(text).toContain("// add servers here");
  expect(parseJsonc(text)).toEqual({ mcpServers: { added: { command: "new" } } });
});

it("saves a copy and names it when a comment cannot stay (#3051)", () => {
  const path = join(homedir(), "inside.json");
  const original =
    '{\n  "mcpServers": {\n    "old": {\n      // token comes from the keychain\n      "command": "old"\n    }\n  }\n}\n';
  writeFileSync(path, original);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(new JsonAdapter().removeServer(path, "old", mcpKey, (entry) => entry.command === "old")).toBe(true);

    expect(readFileSync(`${path}.before-sync`, "utf-8")).toBe(original);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${path}.before-sync`));
  } finally {
    warn.mockRestore();
  }
});
