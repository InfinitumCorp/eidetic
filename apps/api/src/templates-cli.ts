// © Infinitum Corporation®. All rights reserved.

// pnpm templates:reseal
// After a sealing key rotation: re-seals every live template under the current TEMPLATE_SEALING_KEY. Run it with the
// old key in TEMPLATE_SEALING_PREVIOUS_KEYS; once it reports nothing left under an old key, drop that key.
// In demo mode it also seals template files written before sealing existed. Safe to run again: sealed files are skipped.

import { FilesystemBiometricStore, SealedBiometricStore } from "@eidetic/matcher";
import { gateCliArgs } from "./cli-args.js";
import { readEnv } from "./env.js";
import { createPool } from "./pg/pool.js";
import { assertProductionConfig, resolveTemplateSealing } from "./startup.js";
import { resealLiveTemplates } from "./templates-reseal.js";

gateCliArgs("Usage: pnpm templates:reseal");

const env = readEnv();
assertProductionConfig(env);
const store = new SealedBiometricStore(new FilesystemBiometricStore(env.biometricStorePath), resolveTemplateSealing(env));
const pool = createPool(env.databaseUrl);
try {
  const counts = await resealLiveTemplates(pool, store);
  // Counts only: store keys and subject CIDs stay out of process logs.
  console.log(JSON.stringify({ ok: counts.unreadable === 0, keyId: store.keyId, ...counts }));
  if (counts.unreadable > 0) process.exitCode = 1;
} finally {
  await pool.end();
}
