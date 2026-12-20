import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import type { Catalog } from "../catalog/types.js";
import { MEMORY_PINNED_SPEC, MEMORY_UVX_ARGS } from "./constants.js";

describe("upstream memory security baseline", () => {
  it("does not select a version affected by the recorded origin and status advisories", () => {
    const version = /==(\d+)\.(\d+)\.(\d+)$/.exec(MEMORY_PINNED_SPEC);
    expect(version).not.toBeNull();
    const [major, minor] = version?.slice(1, 3).map(Number) ?? [];
    expect(major > 12 || (major === 12 && minor >= 9)).toBe(true);
  });

  it("ships the same runtime pins in the standalone catalog server", () => {
    const contents = readFileSync(new URL("../catalog.yaml", import.meta.url), "utf8");
    const catalog = yaml.load(contents) as Catalog;
    const memory = catalog.mcp_servers.find((server) => server.name === "memory");
    expect(memory?.args).toEqual([...MEMORY_UVX_ARGS, "server"]);
  });
});
