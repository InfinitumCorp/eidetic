// © Infinitum Corporation®. All rights reserved.

// pnpm consent:sweep
// Purges the sealed template of every subject whose consent grants have all lapsed or been withdrawn.
// Each purge is written to the audit log. Safe to run on a schedule: a second run finds nothing to do.

import { gateCliArgs } from "./cli-args.js";
import { SWEEP_ACTOR } from "./consent-schedule.js";
import { readEnv } from "./env.js";
import { createPgRuntime } from "./runtime.js";

// Takes no flags. There is no dry run: an unknown flag (e.g. --dry-run) is refused instead of purging anyway.
gateCliArgs("Usage: pnpm consent:sweep");

const runtime = await createPgRuntime(readEnv());
try {
  const result = await runtime.service.sweepLapsedConsent(SWEEP_ACTOR);
  // Subject CIDs stay out of process and cron logs. Each purge is named in the audit log; these seqs point at them.
  console.log(JSON.stringify({ ok: true, checkedAt: result.checkedAt, purged: result.purged.length, auditSeqs: result.purged.map((item) => item.seq) }));
} finally {
  await runtime.pool.end();
}
