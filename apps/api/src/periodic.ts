// © Infinitum Corporation®. All rights reserved.
//
// A task on a timer inside the API process, for the scheduled consent sweep, audit verification and
// template store check.

/** The first run comes this long after the start, so it does not compete with the boot. */
export const FIRST_RUN_MS = 60_000;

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
    timer = setTimeout(() => {
      running = task().then(() => {
        if (!stopped) schedule(intervalMs);
      });
    }, delayMs);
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
