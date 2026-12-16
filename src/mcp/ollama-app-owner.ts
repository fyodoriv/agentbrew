import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";

/** The launchd label of the Ollama desktop app's login item. */
export const OLLAMA_APP_LABEL = "com.ollama.ollama";

/** The launchd label of the launcher that older agentbrew versions installed. */
export const AGENTBREW_OLLAMA_LABEL = "com.agentbrew.ollama";

/**
 * True when `launchctl list` output shows the Ollama app's login item.
 * The app then owns startup on port 11434, so agentbrew must not start a
 * second server or stop the app's server.
 */
export function ollamaAppOwnsStartup(launchctlListOutput: string): boolean {
  return launchctlListOutput.split("\n").some((line) => line.trim().split(/\s+/).at(-1) === OLLAMA_APP_LABEL);
}

export type RetireResult =
  | { status: "absent" }
  | { status: "retired"; backupPath: string }
  | { status: "restore-mismatch"; backupPath: string };

export interface RetireOptions {
  plistPath: string;
  backupDir: string;
  unload: (plistPath: string) => void;
  /** File copy used for the backup and the restore rehearsal. Tests replace it. */
  copy?: (from: string, to: string) => void;
  stamp?: string;
}

/**
 * Retire an existing agentbrew Ollama plist. It first backs up the plist and
 * rehearses a restore into a scratch file. It unloads and removes the plist
 * only when the restored bytes match the original. On a mismatch it leaves
 * the plist and its job in place.
 */
export function retireAgentbrewOllamaPlist(options: RetireOptions): RetireResult {
  const { plistPath, backupDir, unload } = options;
  const copy = options.copy ?? copyFileSync;
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  if (!existsSync(plistPath)) return { status: "absent" };

  const original = readFileSync(plistPath);
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `${AGENTBREW_OLLAMA_LABEL}.${stamp}.plist`);
  copy(plistPath, backupPath);

  const rehearsalPath = `${backupPath}.restore-check`;
  copy(backupPath, rehearsalPath);
  const restored = existsSync(rehearsalPath) ? readFileSync(rehearsalPath) : Buffer.alloc(0);
  rmSync(rehearsalPath, { force: true });
  if (!restored.equals(original)) return { status: "restore-mismatch", backupPath };

  unload(plistPath);
  rmSync(plistPath, { force: true });
  return { status: "retired", backupPath };
}

export interface DeferOptions {
  dryRun: boolean;
  plistPath: string;
  backupDir: string;
  unload: (plistPath: string) => void;
  load: (plistPath: string) => void;
  /** Probe of the Ollama API on port 11434. */
  isRunning: () => boolean;
  sleep: () => void;
  attempts?: number;
  copy?: (from: string, to: string) => void;
}

export type DeferResult = "dry-run" | "running" | "restore-mismatch" | "restored" | "not-responding";

/**
 * Let the Ollama app own startup. Retire an old agentbrew launcher after a
 * verified backup, then probe the API. When the probe fails after a retire,
 * put the old launcher back. The app, its settings, and the models stay
 * untouched.
 */
export function deferToOllamaApp(options: DeferOptions): DeferResult {
  const { dryRun, plistPath, isRunning } = options;
  if (dryRun) {
    console.log(chalk.blue(`  ~ Ollama app owns startup (${OLLAMA_APP_LABEL}); would not install a launchd agent`));
    if (existsSync(plistPath)) console.log(chalk.blue(`  ~ Would back up and retire ${plistPath}`));
    return "dry-run";
  }

  const result = retireAgentbrewOllamaPlist(options);
  if (result.status === "restore-mismatch") {
    console.log(chalk.yellow(`  ⚠ Backup of ${plistPath} did not restore byte for byte; kept the launcher`));
    console.log(chalk.dim(`      Backup: ${result.backupPath}`));
    return "restore-mismatch";
  }
  console.log(chalk.green(`  ✓ Ollama app owns startup (${OLLAMA_APP_LABEL})`));
  if (result.status === "retired") {
    console.log(chalk.green(`  ✓ Retired ${AGENTBREW_OLLAMA_LABEL}; backup: ${chalk.dim(result.backupPath)}`));
  }

  const attempts = options.attempts ?? 15;
  for (let i = 0; i < attempts; i++) {
    if (isRunning()) {
      console.log(chalk.green("  ✓ Ollama running (app)"));
      return "running";
    }
    if (i < attempts - 1) options.sleep();
  }

  if (result.status === "retired") {
    (options.copy ?? copyFileSync)(result.backupPath, plistPath);
    options.load(plistPath);
    console.log(chalk.yellow(`  ⚠ Ollama app not responding; restored ${AGENTBREW_OLLAMA_LABEL} from backup`));
    return "restored";
  }
  console.log(chalk.yellow("  ⚠ Ollama app not responding; open the Ollama app"));
  return "not-responding";
}
