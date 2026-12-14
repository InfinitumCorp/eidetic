// © Infinitum Corporation®. All rights reserved.

/** How long after a failed check the desk asks again. */
export const HEALTH_RETRY_MS = 5_000;

/** How long one check may take, so a hung connection does not leave the desk waiting on it. */
export const HEALTH_TIMEOUT_MS = 10_000;

/**
 * Asks the API whether it is up, and keeps asking until it is: a desk opened while the API is still starting (or
 * during a short outage) then comes up by itself. `onDown` is told after each failed check, `onUp` once. The returned
 * function stops the checks.
 */
export function watchHealth(onUp: (body: { demoMode?: unknown }) => void, onDown: () => void): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  async function check() {
    const abort = new AbortController();
    const deadline = setTimeout(() => abort.abort(), HEALTH_TIMEOUT_MS);
    let body: unknown;
    try {
      const response = await fetch("/v1/health", { signal: abort.signal });
      body = response.ok ? await response.json() : null;
    } catch {
      body = null;
    } finally {
      clearTimeout(deadline);
    }
    if (stopped) return;
    if (body !== null && typeof body === "object") {
      onUp(body);
      return;
    }
    onDown();
    retry = setTimeout(() => void check(), HEALTH_RETRY_MS);
  }
  void check();
  return () => {
    stopped = true;
    clearTimeout(retry);
  };
}
