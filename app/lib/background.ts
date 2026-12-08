// Runs work after the HTTP response is sent (Next.js `after`), so webhook delivery or expiry
// sweeps never slow down - or fail - the request that triggered them. Outside a request
// scope (unit tests, scripts) `after` throws, so the task runs fire-and-forget instead and
// is tracked so tests can wait for it.
import { after } from "next/server";

declare global {
  var _pendingBackgroundTasks: Set<Promise<void>> | undefined;
}

function pending(): Set<Promise<void>> {
  if (!global._pendingBackgroundTasks) global._pendingBackgroundTasks = new Set();
  return global._pendingBackgroundTasks;
}

export function runInBackground(label: string, task: () => Promise<unknown>): void {
  const safe = async () => {
    try {
      await task();
    } catch (error) {
      console.error(`[background:${label}]`, error);
    }
  };

  try {
    after(safe);
  } catch {
    const promise = safe();
    pending().add(promise);
    void promise.finally(() => pending().delete(promise));
  }
}

/** Test helper: resolves once every fire-and-forget task (and any it spawned) has settled. */
export async function waitForBackgroundTasks(): Promise<void> {
  while (pending().size > 0) {
    await Promise.all([...pending()]);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
