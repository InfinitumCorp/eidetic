// © Infinitum Corporation®. All rights reserved.

/** One fixed window of this length. A caller may make `perMinute` requests in each minute. */
const WINDOW_MS = 60_000;

/** Most callers the limiter remembers at once. Past this, the caller whose window started first is forgotten. */
export const MAX_TRACKED_CALLERS = 10_000;

export type RequestDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RequestLimiter {
  /** Counts one request for `key` (an actor id) and says whether it may proceed. */
  take(key: string): RequestDecision;
}

/**
 * A per-caller request limit for the API: a fixed one-minute window per key, kept in memory and bounded in size.
 * It sits behind sign-in, so a key is always a signed-in actor, never a raw token. A restart clears it, which is
 * acceptable for a brake on bursts; the audit log is the record of what was done.
 */
export function createRequestLimiter(options: { perMinute: number; now?: () => number; maxCallers?: number }): RequestLimiter {
  const now = options.now ?? Date.now;
  const maxCallers = options.maxCallers ?? MAX_TRACKED_CALLERS;
  const windows = new Map<string, { startedAt: number; count: number }>();
  return {
    take(key) {
      const at = now();
      let window = windows.get(key);
      // A clock stepped backwards would otherwise keep a window (and a refusal) open until it caught up.
      if (!window || at - window.startedAt >= WINDOW_MS || at < window.startedAt) {
        if (!window && windows.size >= maxCallers) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined) windows.delete(oldest);
        }
        // Re-insert so the Map's order is by window start: eviction then drops the stalest window, not a busy
        // caller who happened to arrive first (evicting them would hand them a fresh count).
        if (window) windows.delete(key);
        window = { startedAt: at, count: 0 };
        windows.set(key, window);
      }
      if (window.count >= options.perMinute) {
        const retryAfterSeconds = Math.max(1, Math.ceil((window.startedAt + WINDOW_MS - at) / 1000));
        return { allowed: false, retryAfterSeconds };
      }
      window.count += 1;
      return { allowed: true };
    },
  };
}
