// © Infinitum Corporation®. All rights reserved.
//
// The lapsed-consent sweep on a timer inside the API process, for deployments without a cron
// (CONSENT_SWEEP_INTERVAL_HOURS). Off unless set. `pnpm consent:sweep` does the same thing once.

import type { Actor } from "@eidetic/contracts";
import type { ConsentSweepResult } from "@eidetic/pipeline";
import { startPeriodic, type PeriodicTask } from "./periodic.js";

/** The audit log names this process as the actor, so a scheduled sweep is distinguishable from a person. */
export const SWEEP_ACTOR: Actor = { id: "system:consent-sweep", displayName: "Scheduled consent sweep", role: "admin" };

export function startConsentSweepSchedule(options: {
  service: { sweepLapsedConsent: (actor: Actor) => Promise<ConsentSweepResult> };
  intervalHours: number;
  log?: (line: Record<string, unknown>) => void;
}): PeriodicTask {
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  return startPeriodic(async () => {
    try {
      const result = await options.service.sweepLapsedConsent(SWEEP_ACTOR);
      // Subject CIDs stay out of process logs; the audit seqs point at the entries that name them.
      log({ level: "info", msg: "consent sweep", purged: result.purged.length, auditSeqs: result.purged.map((item) => item.seq) });
    } catch (error) {
      // The API keeps serving. The next run tries again.
      log({ level: "error", msg: "consent sweep failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }, options.intervalHours);
}
