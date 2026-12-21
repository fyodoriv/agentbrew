import type { AgentBrewState } from "../types.js";
import { isMemoryEnabled } from "./enable.js";
import {
  installMemoryLaunchAgents,
  kickstartMemoryDaemon,
  memoryLaunchAgentSupported,
  rollbackMemoryDaemonUpgrade,
} from "./launchagent.js";
import {
  createFetchMemoryMcpClient,
  mcpInitializeHealthy,
  probeMemoryToolsList,
  waitForMemoryMcpHealthy,
} from "./mcp-client.js";
import { reconcileAllInstalledPacks } from "./pack-reconcile.js";

export interface PrepareMemoryDeps {
  launchAgentSupported?: () => boolean;
  installLaunchAgents?: () => {
    installed: boolean;
    changed?: boolean;
    upgradeBlocked?: boolean;
    upgradeBackup?: string;
    reason?: string;
  };
  initializeHealthy?: () => Promise<boolean>;
  toolsListHealthy?: () => Promise<boolean>;
  readinessHealthy?: () => Promise<boolean>;
  waitUntilHealthy?: () => Promise<boolean>;
  kickstart?: () => boolean | undefined;
}

/** After an upgrade the old plist is restored first; the message says what happened. */
function unhealthyMessage(upgradeBackup: string | undefined): string {
  if (!upgradeBackup) return "shared memory MCP unavailable after LaunchAgent reconciliation";
  return rollbackMemoryDaemonUpgrade(upgradeBackup, "the upgraded memory job did not answer tools/list");
}

/** Ensure loopback memory daemon is reachable before MCP fanout when memory is enabled. */
export async function prepareMemoryForMcpSync(state: AgentBrewState, deps: PrepareMemoryDeps = {}): Promise<void> {
  if (!isMemoryEnabled(state)) return;
  const supported = (deps.launchAgentSupported ?? memoryLaunchAgentSupported)();
  const install = deps.installLaunchAgents ?? (() => installMemoryLaunchAgents({ upgradeOlderShape: true }));
  const initializeHealthy = deps.initializeHealthy ?? (() => mcpInitializeHealthy());
  // Retries before the kickstart below: `kickstart -k` kills a busy but healthy daemon.
  const toolsListHealthy = deps.toolsListHealthy ?? (async () => (await probeMemoryToolsList()).ok);
  const readinessHealthy =
    deps.readinessHealthy ??
    (async () => {
      const initialized = await initializeHealthy();
      return initialized && (await toolsListHealthy());
    });
  const waitUntilHealthy = deps.waitUntilHealthy ?? (() => waitForMemoryMcpHealthy());
  const kickstart = deps.kickstart ?? kickstartMemoryDaemon;

  const launchAgent: ReturnType<typeof install> = supported
    ? install()
    : { installed: false, changed: false, upgradeBlocked: false };
  if (launchAgent.upgradeBlocked) {
    throw new Error(launchAgent.reason ?? "memory upgrade is blocked pending a protected backup");
  }
  let healthy = launchAgent.changed ? await waitUntilHealthy() : await readinessHealthy();
  if (!healthy && supported) {
    kickstart();
    healthy = await waitUntilHealthy();
  }
  if (!healthy) throw new Error(unhealthyMessage(launchAgent.upgradeBackup));
}

/** Reconcile only installed pack ledgers — never auto-installs discovered packs. */
export async function syncInstalledMemoryPacks(state: AgentBrewState): Promise<number> {
  if (!isMemoryEnabled(state)) return 0;
  await prepareMemoryForMcpSync(state);
  const client = createFetchMemoryMcpClient();
  const results = await reconcileAllInstalledPacks(client);
  return results.length;
}
