/** Diagnostic scans keep other sources. Writers must reject an incomplete inventory. */
export function reportSourceError(error: Error): void {
  console.error(error.message);
}

export function stopOnSourceError(error: Error): never {
  throw new Error(`${error.message} Kept deployed copies.`, { cause: error });
}

export function readSource<T>(
  label: string,
  read: () => T[],
  onError: (error: Error) => void = reportSourceError,
): T[] {
  try {
    return read();
  } catch (cause) {
    const path = (cause as NodeJS.ErrnoException)?.path;
    const location = path && !label.endsWith(path) ? `${label} at ${path}` : label;
    onError(new Error(`Cannot read ${location}. Restore read access and retry.`, { cause }));
    return [];
  }
}
