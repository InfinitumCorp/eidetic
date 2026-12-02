// © Infinitum Corporation®. All rights reserved.

import type { Pool } from "pg";

export interface Resealer {
  reseal(key: string): Promise<boolean>;
}

export interface ResealCounts {
  live: number;
  resealed: number;
  alreadyCurrent: number;
  unreadable: number;
  /** Purged by a withdrawal or the lapsed-consent sweep after the list was read. Left purged. */
  purgedMeanwhile: number;
}

/**
 * Re-seal every live template under the current key, while the API keeps running.
 *
 * Withdrawals and the lapsed-consent sweep delete a template file while they hold the subject's row lock. Each
 * template here is re-sealed under that same lock, after checking its pointer is still live, so a re-seal can never
 * write back a file a withdrawal has just deleted. One subject is locked at a time, and only for one file.
 */
export async function resealLiveTemplates(pool: Pool, store: Resealer): Promise<ResealCounts> {
  const live = await pool.query<{ id: string; cid: string }>(
    "SELECT id, cid FROM template_pointers WHERE purged_at IS NULL ORDER BY created_at ASC",
  );
  const counts: ResealCounts = { live: live.rowCount ?? 0, resealed: 0, alreadyCurrent: 0, unreadable: 0, purgedMeanwhile: 0 };
  for (const row of live.rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT cid FROM subjects WHERE cid = $1 FOR UPDATE", [row.cid]);
      const still = await client.query<{ store_key: string }>(
        "SELECT store_key FROM template_pointers WHERE id = $1 AND purged_at IS NULL",
        [row.id],
      );
      const key = still.rows[0]?.store_key;
      if (!key) {
        counts.purgedMeanwhile += 1;
      } else {
        try {
          if (await store.reseal(key)) counts.resealed += 1;
          else counts.alreadyCurrent += 1;
        } catch {
          // Missing, sealed under a key this process lacks, or tampered with. Left as it is; matching already skips it.
          counts.unreadable += 1;
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return counts;
}
