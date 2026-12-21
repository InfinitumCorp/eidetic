// © Infinitum Corporation®. All rights reserved.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

/** Session advisory lock key for migrations ("eidetic" in ASCII). Every API instance takes the same one. */
export const MIGRATION_LOCK_KEY = 0x656964657469;

/**
 * Apply pending migrations in file-name order. Two API instances starting at once would both try to apply the
 * same file; a session advisory lock makes the second wait, then find nothing left to do.
 */
export async function migrate(pool: Pool, directory: string): Promise<void> {
  const files = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const client = await pool.connect();
  let unlockFailed: Error | null = null;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      for (const file of files) {
        const existing = await client.query("SELECT id FROM schema_migrations WHERE id = $1", [file]);
        if (existing.rowCount) continue;
        const sql = readFileSync(path.join(directory, file), "utf8");
        try {
          await client.query("BEGIN");
          await client.query(sql);
          await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
          await client.query("COMMIT");
        } catch (error) {
          // A rollback that fails too (the connection dropped) must not hide why the migration failed.
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      } catch (error) {
        unlockFailed = error instanceof Error ? error : new Error(String(error));
      }
    }
  } finally {
    // A connection whose unlock failed may still hold the session lock: destroy it rather than return it to the pool.
    client.release(unlockFailed ?? undefined);
  }
}
