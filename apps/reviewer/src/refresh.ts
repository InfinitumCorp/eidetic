// © Infinitum Corporation®. All rights reserved.

/** How often an open desk reads the review queue again. */
export const QUEUE_REFRESH_MS = 30_000;

/**
 * Reads the queue again while the desk is on screen, so reviews queued after it was opened show up without a reload.
 * A hidden tab asks nothing and catches up as soon as it is shown. Reads never overlap, and a failed one is left for
 * the next turn. The returned function stops the refreshing.
 */
export function watchQueue(refresh: () => Promise<unknown>): () => void {
  let busy = false;
  async function run() {
    if (busy || document.visibilityState === "hidden") return;
    busy = true;
    try {
      await refresh();
    } catch {
      // The queue on screen stays; a refused sign-in is reported by the request itself.
    } finally {
      busy = false;
    }
  }
  const onShown = () => void run();
  const timer = setInterval(onShown, QUEUE_REFRESH_MS);
  document.addEventListener("visibilitychange", onShown);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onShown);
  };
}
