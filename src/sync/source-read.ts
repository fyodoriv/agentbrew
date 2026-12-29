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
      console.error(`Source ${path ?? label} is gone. Skipping it.`);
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
