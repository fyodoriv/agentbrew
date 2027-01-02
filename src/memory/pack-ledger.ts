import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { memoryPackLedgerPath, memoryPacksLedgerDir } from "./paths.js";

export interface PackLedgerRecordState {
  memoryId: string;
  revision: number;
  sourceFingerprint: string;
  contentFingerprint: string;
  /** Tags supplied by the pack at the last successful reconcile. */
  sourceTags?: string[];
}

export interface PackInstallLedger {
  packId: string;
  version: string;
  fingerprint: string;
  packPath: string;
  installedAt: string;
  records: Record<string, PackLedgerRecordState>;
  /** Previous row IDs recorded before content edits. Uninstall verifies ownership again. */
  predecessorIds?: string[];
}

/** A ledger file exists but does not parse. Never read it as "no ledger". */
export class PackLedgerParseError extends Error {
  constructor(
    readonly path: string,
    readonly packId: string,
    cause: unknown,
  ) {
    super(
      `Pack ledger ${path} does not parse (${cause instanceof Error ? cause.message : String(cause)}). ` +
        `Move it aside, then run \`agentbrew memory pack install ${packId}\` to rebuild it.`,
    );
    this.name = "PackLedgerParseError";
  }
}

/** Returns undefined only when no ledger file exists; throws PackLedgerParseError when it does not parse. */
export function readPackLedger(packId: string): PackInstallLedger | undefined {
  const path = memoryPackLedgerPath(packId);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as PackInstallLedger;
  } catch (error) {
    throw new PackLedgerParseError(path, packId, error);
  }
}

/** Atomic write: an interrupted write keeps the old ledger instead of truncating it. */
export function writePackLedger(ledger: PackInstallLedger): void {
  mkdirSync(memoryPacksLedgerDir(), { recursive: true });
  writeFileAtomicSync(memoryPackLedgerPath(ledger.packId), `${JSON.stringify(ledger, null, 2)}\n`, "utf-8");
}

export function deletePackLedger(packId: string): boolean {
  const path = memoryPackLedgerPath(packId);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

export function listInstalledPackLedgers(): PackInstallLedger[] {
  const dir = memoryPacksLedgerDir();
  if (!existsSync(dir)) return [];
  const ledgers: PackInstallLedger[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const packId = file.replace(/\.json$/, "");
    const ledger = readPackLedger(packId);
    if (ledger) ledgers.push(ledger);
  }
  return ledgers;
}
