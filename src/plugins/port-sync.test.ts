import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import yaml from "js-yaml";
import { afterEach, expect, it, vi } from "vitest";
import { fixtureDir } from "../test-utils/plugin-fixture.js";
import { registerPluginCommands } from "./cli-plugin.js";

const previous = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = previous;
});

function run(plugin: string, base: string, pairs?: unknown) {
  const manifest = { schema: 1, name: "example", version: "1.0.0" };
  writeFileSync(join(plugin, "agentbrew-plugin.yaml"), yaml.dump(manifest));
  if (pairs !== undefined) writeFileSync(join(plugin, "port-sync.yaml"), yaml.dump({ port_sync: pairs }));
  const program = new Command().exitOverride();
  registerPluginCommands(program);
  const group = program.commands.find((c) => c.name() === "plugin");
  expect(group?.commands.map((c) => c.name())).toContain("port-sync");
  vi.spyOn(process, "cwd").mockReturnValue(base);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  program.parse(["plugin", "port-sync", plugin], { from: "user" });
  return { code: process.exitCode, output: [...out.mock.calls, ...err.mock.calls].flat().join("\n") };
}

it("names only changed pairs without copying or printing file contents", () => {
  const plugin = fixtureDir("plugin-");
  const base = fixtureDir("base-");
  const pairs = ["first", "same", "last"].map((name) => ({ plugin: name, base: `${name}.md` }));
  for (const pair of pairs) {
    writeFileSync(join(plugin, pair.plugin), "local text");
    writeFileSync(join(base, pair.base), pair.plugin === "same" ? "local text" : "upstream text");
  }
  const result = run(plugin, base, pairs);
  expect(result.code).toBe(1);
  expect(result.output).toMatch(/first .*first\.md/);
  expect(result.output).toMatch(/last .*last\.md/);
  expect(result.output).not.toMatch(/same|local text|upstream text/);
  expect(readFileSync(join(plugin, "first"), "utf8")).toBe("local text");
  expect(readFileSync(join(base, "first.md"), "utf8")).toBe("upstream text");
});

it.each([{ pairs: undefined }, { pairs: [{ plugin: "copy", base: "original" }] }])("stays quiet without drift (%j)", ({
  pairs,
}) => {
  const plugin = fixtureDir("plugin-");
  const base = fixtureDir("base-");
  writeFileSync(join(plugin, "copy"), "same");
  writeFileSync(join(base, "original"), "same");
  expect(run(plugin, base, pairs)).toEqual({ code: 0, output: "" });
});

it.each([
  "missing",
  "../outside",
  "/absolute",
  "link",
  "..\\outside",
  "C:/outside",
])("rejects unavailable or unsafe paths (%s)", (path) => {
  const plugin = fixtureDir("plugin-");
  const base = fixtureDir("base-");
  writeFileSync(join(base, "original"), "same");
  symlinkSync(join(base, "original"), join(plugin, "link"));
  const result = run(plugin, base, [{ plugin: path, base: "original" }]);
  expect(result.code).toBe(2);
  expect(result.output).toMatch(/port-sync.yaml|original/);
  expect(result.output).not.toContain(base);
});

it("rejects a linked directory in a plugin path", () => {
  const plugin = fixtureDir("plugin-");
  const base = fixtureDir("base-");
  writeFileSync(join(base, "original"), "same");
  symlinkSync(base, join(plugin, "nested"), "dir");
  expect(run(plugin, base, [{ plugin: "nested/original", base: "original" }]).code).toBe(2);
});

it("rejects a linked file in the base checkout", () => {
  const plugin = fixtureDir("plugin-");
  const base = fixtureDir("base-");
  writeFileSync(join(plugin, "copy"), "same");
  symlinkSync(join(plugin, "copy"), join(base, "linked"));
  expect(run(plugin, base, [{ plugin: "copy", base: "linked" }]).code).toBe(2);
});

it("reports a malformed pair list instead of treating it as absent", () => {
  const result = run(fixtureDir("plugin-"), fixtureDir("base-"), [{ plugin: "copy" }]);
  expect(result.code).toBe(2);
  expect(result.output).toContain("port-sync.yaml");
});
