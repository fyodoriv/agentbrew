/**
 * Fill a lock that this process has just created. When that first write fails,
 * no work has started under the lock, so take it away again. Left behind, it
 * would have no readable owner and would block every later run.
 */
export function fillFreshLock<T>(fill: () => T, remove: () => void): T {
  try {
    return fill();
  } catch (error) {
    try {
      remove();
    } catch {
      // The first error is the one the person needs.
    }
    throw error;
  }
}
