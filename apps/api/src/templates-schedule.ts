// © Infinitum Corporation®. All rights reserved.
//
// The template store checked against the database on a timer inside the API process
// (TEMPLATE_CHECK_INTERVAL_HOURS). Off unless set. It only reads: removing leftovers stays a person's decision,
// with `pnpm templates:check -- --delete-leftovers`.

import { startPeriodic, type PeriodicTask } from "./periodic.js";
import type { TemplateCheckReport } from "./templates-check.js";

export function startTemplateCheckSchedule(options: {
  check: () => Promise<TemplateCheckReport>;
  intervalHours: number;
  log?: (line: Record<string, unknown>) => void;
}): PeriodicTask {
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  return startPeriodic(async () => {
    try {
      // The report is counts only: no store key and no subject reaches the log.
      const { ok, ...counts } = await options.check();
      if (ok) log({ level: "info", msg: "template store matches the database", ...counts });
      else log({ level: "error", msg: "TEMPLATE STORE DOES NOT MATCH THE DATABASE", ...counts });
    } catch (error) {
      log({ level: "error", msg: "template check could not run", error: error instanceof Error ? error.name : "unknown" });
    }
  }, options.intervalHours);
}
