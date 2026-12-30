/**
 * A server is saved in state before the apps are written. One app that fails
 * must not lose the record, so the Agentfile write follows the state, not the apps.
 */

import { requireState } from "../state.js";

/** Stop the CLI before it lists or syncs a server that it cannot save. */
export function requireMcpState() {
  const state = requireState({ stderr: true });
  if (!state) process.exitCode = 1;
  return state;
}

const RECORDED = "mcpServerRecorded";

/** Mark an app write that failed after the server was saved. */
export function afterRecord(error: unknown): unknown {
  return error instanceof Error ? Object.assign(error, { [RECORDED]: true }) : error;
}

/** Write the caller's own list of the server when `adding` saved it, also when an app write failed. */
export async function listRecordedServer(adding: Promise<void>, list: () => void): Promise<void> {
  try {
    await adding;
  } catch (error) {
    if (error instanceof Error && RECORDED in error) list();
    throw error;
  }
  list();
}
