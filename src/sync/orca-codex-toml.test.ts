import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { editTomlServers } from "../mcp/toml-server-edits.js";

describe("Orca MCP TOML edits", () => {
  it.each(["\n", "\r\n"])("separates a new table with one blank %j line", (eol) => {
    const changes = new Map([["managed", { command: "echo" }]]);
    const ownerText = ["[features]", "example = true"].join(eol);
    const expected = [ownerText, "", "[mcp_servers.managed]", 'command = "echo"', ""].join(eol);
    for (const suffix of ["", eol, eol + eol]) {
      expect(editTomlServers(ownerText + suffix, "mcp_servers", changes)).toBe(expected);
    }
  });

  it.each(["\n", "\r\n"])("preserves all other bytes after three updates with %j line endings", (eol) => {
    const fixture = readFileSync(new URL("./fixtures/orca-codex.toml", import.meta.url), "utf-8").replaceAll("\n", eol);
    const section = [
      "[mcp_servers.managed]",
      'command = "tool-0"',
      "",
      "  [mcp_servers.managed.env]",
      '  EXAMPLE = "fixture"',
    ].join(eol);
    const original = fixture.replace("[features]", `${section}${eol}${eol}[features]`);
    let updated = original;
    for (const tool of ["tool-1", "tool-2", "tool-3"]) {
      updated = editTomlServers(
        updated,
        "mcp_servers",
        new Map([["managed", { command: tool, env: { EXAMPLE: "fixture" } }]]),
      );
    }
    expect(updated).toBe(original.replace("tool-0", "tool-3"));
  });
});
