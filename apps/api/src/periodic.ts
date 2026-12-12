// © Infinitum Corporation®. All rights reserved.
//
// A task on a timer inside the API process, for the scheduled consent sweep, audit verification and
// template store check.

/** The first run comes this long after the start, so it does not compete with the boot. */
export const FIRST_RUN_MS = 60_000;

/**
 * The longest delay one Node timer holds (2^31 - 1 ms, about 24.8 days). A longer one fires after 1 ms, so an
 * interval past it (the settings allow up to 720 hours) would rerun the task back to back. Longer waits are chained.
 */
export const MAX_TIMER_MS = 2_147_483_647;

export interface PeriodicTask {
  /** No further runs. Resolves when a run already under way has finished. */
  stop: () => Promise<void>;
}

/** `task` handles its own errors: it must not reject. */
export function startPeriodic(task: () => Promise<void>, intervalHours: number): PeriodicTask {
  const intervalMs = intervalHours * 60 * 60 * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  // The next run is timed from the end of the last one, so a slow run never overlaps itself.
  const schedule = (delayMs: number) => {
    const stepMs = Math.min(delayMs, MAX_TIMER_MS);
    timer = setTimeout(() => {
      if (stopped) return;
      if (delayMs > stepMs) {
        schedule(delayMs - stepMs);
        return;
      }
      running = task().then(() => {
        if (!stopped) schedule(intervalMs);
      });
    }, stepMs);
    timer.unref?.();
  };
  schedule(Math.min(FIRST_RUN_MS, intervalMs));
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      return running;
    },
  };
}
