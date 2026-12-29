import { logSkipped } from "./core/logger.js";
import { snapshotAgentConfigs } from "./ops.js";

/** The caller that makes the first write owns this sync's rollback point.
 * Never retry after an Agentfile may have replaced the original rules. */
export function snapshotBeforeSync(options?: { dryRun?: boolean; snapshotHandled?: boolean }): void {
  if (options?.dryRun || options?.snapshotHandled) return;
  try {
    snapshotAgentConfigs();
  } catch (e) {
    logSkipped("sync/snapshotAgentConfigs", e);
  }
}
