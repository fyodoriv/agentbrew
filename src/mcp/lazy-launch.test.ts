import { expect, it } from "vitest";
import { loadCatalog } from "../catalog/types.js";
import { lazyCatalogLaunches } from "./lazy-launch.js";

it("wraps only the exact catalog launch before MCP fan-out", () => {
  const args = loadCatalog().mcp_servers.find((entry) => entry.name === "playwright")?.args ?? [];
  const server = { name: "playwright", command: "npx", args, env: {}, source: "agentfile" };
  const custom = { ...server, args: [...args, "--headless"] };
  const remote = { ...server, url: "https://example.com/mcp" };
  const other = { ...server, name: "other" };
  const binary = "/bin/agentbrew-hook";
  expect(lazyCatalogLaunches([server, custom, remote, other], () => binary)).toEqual([
    { ...server, command: binary, args: ["lazy-mcp", "--npm-bin", "playwright-mcp", "npx", ...args] },
    custom,
    remote,
    other,
  ]);
  expect(lazyCatalogLaunches([server], () => undefined)).toEqual([server]);
});
