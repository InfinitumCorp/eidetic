// © Infinitum Corporation®. All rights reserved.

// pnpm templates:reseal
// After a sealing key rotation: re-seals every live template under the current TEMPLATE_SEALING_KEY. Run it with the
// old key in TEMPLATE_SEALING_PREVIOUS_KEYS; once it reports nothing left under an old key, drop that key.
// In demo mode it also seals template files written before sealing existed. Safe to run again: sealed files are skipped.

import { FilesystemBiometricStore, SealedBiometricStore } from "@eidetic/matcher";
import { readEnv } from "./env.js";
import { createPool } from "./pg/pool.js";
import { assertProductionConfig, resolveTemplateSealing } from "./startup.js";

const env = readEnv();
assertProductionConfig(env);
const store = new SealedBiometricStore(new FilesystemBiometricStore(env.biometricStorePath), resolveTemplateSealing(env));
const pool = createPool(env.databaseUrl);
try {
  const live = await pool.query<{ store_key: string }>("SELECT store_key FROM template_pointers WHERE purged_at IS NULL ORDER BY created_at ASC");
  let resealed = 0;
  let current = 0;
  let unreadable = 0;
  for (const row of live.rows) {
    try {
      if (await store.reseal(row.store_key)) resealed += 1;
      else current += 1;
    } catch {
      // Missing, sealed under a key this process lacks, or tampered with. Left as it is; matching already skips it.
      unreadable += 1;
    }
  }
  // Counts only: store keys and subject CIDs stay out of process logs.
  console.log(JSON.stringify({ ok: unreadable === 0, keyId: store.keyId, live: live.rowCount ?? 0, resealed, alreadyCurrent: current, unreadable }));
  if (unreadable > 0) process.exitCode = 1;
} finally {
  await pool.end();
}
