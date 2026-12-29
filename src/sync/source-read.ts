import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync } from "node:fs";

// Each CLI invocation shares its missing paths across scans, including parallel modules.
const missingSources = new AsyncLocalStorage<Set<string>>();

export function withSourceWarnings<T>(run: () => T): T {
  return missingSources.run(new Set<string>(), run);
}

/** Print the warning for a missing source once in each invocation. */
export function warnSourceGone(path: string, print: () => void): void {
  const seen = missingSources.getStore();
  if (seen?.has(path)) return;
  seen?.add(path);
  print();
}

/** An incomplete folder scan cannot establish which source owns an existing target. */
export function isMissingTarget(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Diagnostic scans keep other sources. Writers must reject an incomplete inventory. */
export function reportSourceError(error: Error): void {
  console.error(error.message);
}

export function readSourceValue<T>(
  label: string,
  read: () => T,
  onError: (error: Error) => void = reportSourceError,
): T | undefined {
  try {
    return read();
  } catch (cause) {
    const path = (cause as NodeJS.ErrnoException)?.path;
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") {
      const source = path ?? label;
      warnSourceGone(source, () => console.error(`Source ${source} is gone. Skipping it.`));
      return undefined;
    }
    const location = path && !label.endsWith(path) ? `${label} at ${path}` : label;
    onError(new Error(`Cannot read ${location}. Restore read access and retry.`, { cause }));
    return undefined;
  }
}

export function readSource<T>(label: string, read: () => T[], onError?: (error: Error) => void): T[] {
  return readSourceValue(label, read, onError) ?? [];
}
