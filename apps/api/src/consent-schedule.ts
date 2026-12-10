// © Infinitum Corporation®. All rights reserved.
//
// The lapsed-consent sweep on a timer inside the API process, for deployments without a cron
// (CONSENT_SWEEP_INTERVAL_HOURS). Off unless set. `pnpm consent:sweep` does the same thing once.

import type { Actor } from "@eidetic/contracts";
import type { ConsentSweepResult } from "@eidetic/pipeline";

/** The audit log names this process as the actor, so a scheduled sweep is distinguishable from a person. */
export const SWEEP_ACTOR: Actor = { id: "system:consent-sweep", displayName: "Scheduled consent sweep", role: "admin" };

/** The first sweep runs this long after the start, so it does not compete with the boot. */
export const FIRST_SWEEP_MS = 60_000;

export interface ConsentSweepSchedule {
  /** No further sweeps. Resolves when a sweep already running has finished. */
  stop: () => Promise<void>;
}

export function startConsentSweepSchedule(options: {
  service: { sweepLapsedConsent: (actor: Actor) => Promise<ConsentSweepResult> };
  intervalHours: number;
  log?: (line: Record<string, unknown>) => void;
}): ConsentSweepSchedule {
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  const intervalMs = options.intervalHours * 60 * 60 * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;

  const sweep = async () => {
    try {
      const result = await options.service.sweepLapsedConsent(SWEEP_ACTOR);
      // Subject CIDs stay out of process logs; the audit seqs point at the entries that name them.
      log({ level: "info", msg: "consent sweep", purged: result.purged.length, auditSeqs: result.purged.map((item) => item.seq) });
    } catch (error) {
      // The API keeps serving. The next run tries again.
      log({ level: "error", msg: "consent sweep failed", error: error instanceof Error ? error.name : "unknown" });
    }
  };

  // The next run is timed from the end of the last one, so a slow sweep never overlaps itself.
  const schedule = (delayMs: number) => {
    timer = setTimeout(() => {
      running = sweep().then(() => {
        if (!stopped) schedule(intervalMs);
      });
    }, delayMs);
    timer.unref?.();
  };
  schedule(Math.min(FIRST_SWEEP_MS, intervalMs));

  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      return running;
    },
  };
}
