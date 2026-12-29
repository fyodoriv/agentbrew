// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the placeholders are the data under test
import { describe, expect, it } from "vitest";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { getAdapter } from "./adapters.js";
import { canSetUpDirectly, mcpSetupRoute, placeholderNames } from "./direct-setup.js";

const server = (over: Partial<McpServer> = {}): McpServer => ({
  name: "fixture",
  command: "npx",
  args: ["-y", "fixture-mcp"],
  env: {},
  source: "catalog",
  ...over,
});

const sameName = server({ env: { FIXTURE_TOKEN: "${FIXTURE_TOKEN}" } });
const inArgs = server({ args: ["--dir", "${FIXTURE_DIR}"] });

const entry = (agent: string, input: McpServer) => {
  const definition = AGENT_DEFINITIONS.find((candidate) => candidate.name === agent);
  return getAdapter({ name: agent, mcpFormat: definition?.mcpFormat }).toEntry(input, agent);
};

describe("mcpSetupRoute", () => {
  it("sends a server without a placeholder through MCPM", () => {
    expect(mcpSetupRoute(server({ env: { LOG_LEVEL: "info" } }))).toBe("mcpm");
  });

  it.each([
    ["env", sameName],
    ["args", inArgs],
    ["command", server({ command: "${FIXTURE_BIN}" })],
    ["url", server({ url: "https://${FIXTURE_HOST}/mcp" })],
    ["headers", server({ headers: { Authorization: "Bearer ${FIXTURE_TOKEN}" } })],
    ["default form", server({ env: { HOME_DIR: "${HOME:-}" } })],
    ["opencode form", server({ env: { A: "{env:FIXTURE_TOKEN}" } })],
  ])("sets up a server with a placeholder in %s directly", (_field, input) => {
    expect(mcpSetupRoute(input)).toBe("direct");
  });

  it("returns variable names only, once each", () => {
    const input = server({ args: ["${B}"], env: { X: "${A:-fallback}", Y: "${B}" } });
    expect(placeholderNames(input)).toEqual(["A", "B"]);
  });
});

describe("direct entry per agent format", () => {
  it.each(["claude-code", "gemini-cli"])("%s keeps the ${VAR:-} form it expands", (agent) => {
    expect(entry(agent, sameName).env).toEqual({ FIXTURE_TOKEN: "${FIXTURE_TOKEN:-}" });
    expect(entry(agent, inArgs).args).toEqual(["--dir", "${FIXTURE_DIR:-}"]);
  });

  it.each(["copilot"])("%s gets the ${env:VAR} form", (agent) => {
    expect(entry(agent, sameName).env).toEqual({ FIXTURE_TOKEN: "${env:FIXTURE_TOKEN}" });
  });

  it("opencode gets the {env:VAR} form in environment and command", () => {
    expect(entry("opencode", sameName).environment).toEqual({ FIXTURE_TOKEN: "{env:FIXTURE_TOKEN}" });
    expect(entry("opencode", inArgs).command).toEqual(["npx", "--dir", "{env:FIXTURE_DIR}"]);
  });

  it("converts the OpenCode executable alongside its arguments", () => {
    expect(entry("opencode", { ...inArgs, command: "${FIXTURE_BIN}" }).command).toEqual([
      "{env:FIXTURE_BIN}",
      "--dir",
      "{env:FIXTURE_DIR}",
    ]);
  });

  it("codex forwards a same-name variable by name", () => {
    const written = entry("codex", sameName);
    expect(written.env_vars).toEqual(["FIXTURE_TOKEN"]);
    expect(written.env).toBeUndefined();
  });

  it.each([
    ["without env_vars", {}],
    ["with the old literal placeholder", { env_vars: ["FIXTURE_TOKEN"], env: { FIXTURE_TOKEN: "${FIXTURE_TOKEN}" } }],
  ])("codex repairs an existing entry %s", (_what, old) => {
    const adapter = getAdapter({ name: "codex", mcpFormat: "toml" });
    const desired = entry("codex", sameName);
    const entries = { fixture: { command: "npx", args: ["-y", "fixture-mcp"], ...structuredClone(old) } };
    expect(adapter.entriesMatch(entries.fixture, desired)).toBe(false);
    adapter.applyUpdate(entries, "fixture", desired);
    expect(entries.fixture).toEqual(desired);
    expect(adapter.entriesMatch(entries.fixture, desired)).toBe(true);
  });

  it("codex keeps a value the user typed for a forwarded variable", () => {
    const adapter = getAdapter({ name: "codex", mcpFormat: "toml" });
    const typed = { command: "npx", args: ["-y", "fixture-mcp"], env: { FIXTURE_TOKEN: "typed-fixture" } };
    expect(adapter.entriesMatch(typed, entry("codex", sameName))).toBe(true);
  });

  it("roo-code gets ${env:VAR} in args", () => {
    expect(entry("roo-code", inArgs).args).toEqual(["--dir", "${env:FIXTURE_DIR}"]);
  });

  it.each(["claude-desktop", "cline", "goose"])("%s is not written: it expands nothing", (agent) => {
    expect(canSetUpDirectly(sameName, agent)).toBe(false);
  });

  it("codex and roo-code refuse what they cannot expand", () => {
    expect(canSetUpDirectly(inArgs, "codex")).toBe(false);
    expect(canSetUpDirectly(server({ env: { OTHER: "${FIXTURE_TOKEN}" } }), "codex")).toBe(false);
    expect(canSetUpDirectly(sameName, "roo-code")).toBe(false);
  });

  it.each(["claude-code", "gemini-cli", "copilot", "opencode", "kiro", "amp"])("%s is written", (agent) => {
    expect(canSetUpDirectly(sameName, agent)).toBe(true);
  });
});
