import { isDeepStrictEqual } from "node:util";
import { binaryLists, findNativeHookBinary } from "../hooks/native-entry.js";
import type { McpServer } from "../types.js";
import { catalogLaunchEntries, pinCatalogLaunches } from "./catalog-pin-sweep.js";

function starter(): string | undefined {
  const binary = findNativeHookBinary();
  return binary && binaryLists(binary, "agentbrew-hook lazy-mcp") ? binary : undefined;
}

/** Keep state portable. Only change the exact pinned command sent to clients. */
export function lazyCatalogLaunches(active: McpServer[], resolve = starter): McpServer[] {
  const catalog = catalogLaunchEntries();
  const servers = pinCatalogLaunches(active, catalog);
  if (!servers.some((server) => !server.url && server.command === "npx")) return servers;
  let binary: string | undefined;
  return servers.map((server) => {
    if (server.url || server.command !== "npx") return server;
    const entry = catalog.find((item) => item.name === server.name);
    if (!entry?.lazyBin || entry.command !== server.command || !isDeepStrictEqual(entry.args, server.args)) {
      return server;
    }
    binary ??= resolve();
    if (!binary) return server;
    return {
      ...server,
      command: binary,
      args: ["lazy-mcp", "--npm-bin", entry.lazyBin, server.command, ...server.args],
    };
  });
}
