// © Infinitum Corporation®. All rights reserved.
//
// The audit chain verified on a timer inside the API process (AUDIT_VERIFY_INTERVAL_HOURS). Off unless set.
// A good run logs the head as <seq>:<hash>. Process logs are kept outside the database, so those lines are anchors:
// `pnpm audit:verify -- --anchor <seq>:<hash>` later shows whether the log still holds that entry.

import type { VerifyResult } from "@eidetic/audit";
import { startPeriodic, type PeriodicTask } from "./periodic.js";

export function startAuditVerifySchedule(options: {
  service: { verifyAudit: () => Promise<VerifyResult> };
  intervalHours: number;
  log?: (line: Record<string, unknown>) => void;
}): PeriodicTask {
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  return startPeriodic(async () => {
    try {
      const result = await options.service.verifyAudit();
      if (result.ok) {
        log({ level: "info", msg: "audit chain verified", entries: result.entries, anchor: result.head ? `${result.headSeq}:${result.head}` : null });
      } else {
        // The errors name sequence numbers and what did not match, never a subject.
        log({ level: "error", msg: "AUDIT CHAIN FAILED VERIFICATION", entries: result.entries, problems: result.errors.length, errors: result.errors.slice(0, 5) });
      }
    } catch (error) {
      log({ level: "error", msg: "audit verification could not run", error: error instanceof Error ? error.name : "unknown" });
    }
  }, options.intervalHours);
}
