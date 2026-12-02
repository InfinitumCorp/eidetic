// © Infinitum Corporation®. All rights reserved.
// Runs against the same disposable database as pg.integration.test.ts, in its own schema so the two never collide.

import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { resealLiveTemplates } from "../templates-reseal.js";

const url = process.env.DATABASE_URL_TEST ?? "postgres://eidetic:eidetic@127.0.0.1:5432/eidetic_test";
const SCHEMA = "reseal_test";

async function canConnect(): Promise<boolean> {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

const live = await canConnect();

describe.skipIf(!live)("templates:reseal", () => {
  const pool = new Pool({ connectionString: url, options: `-c search_path=${SCHEMA}` });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  it("skips a template a withdrawal purged after the list was read, and never writes it back", async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query("CREATE TABLE subjects (cid TEXT PRIMARY KEY)");
    await pool.query(
      `CREATE TABLE template_pointers (id TEXT PRIMARY KEY, cid TEXT NOT NULL REFERENCES subjects (cid), store_key TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL, purged_at TIMESTAMPTZ)`,
    );
    await pool.query("INSERT INTO subjects (cid) VALUES ('cid://infinitum/a'), ('cid://infinitum/b'), ('cid://infinitum/c')");
    await pool.query(
      `INSERT INTO template_pointers (id, cid, store_key, created_at, purged_at) VALUES
        ('t1', 'cid://infinitum/a', 'templates/a', now() - interval '3 minutes', NULL),
        ('t2', 'cid://infinitum/b', 'templates/b', now() - interval '2 minutes', NULL),
        ('t3', 'cid://infinitum/c', 'templates/c', now() - interval '1 minute', now())`,
    );

    const written: string[] = [];
    const store = {
      async reseal(key: string) {
        written.push(key);
        // While the first template is being re-sealed, a withdrawal purges the second one.
        if (key === "templates/a") await pool.query("UPDATE template_pointers SET purged_at = now() WHERE id = 't2'");
        return true;
      },
    };
    const counts = await resealLiveTemplates(pool, store);
    expect(written).toEqual(["templates/a"]);
    expect(counts).toEqual({ live: 2, resealed: 1, alreadyCurrent: 0, unreadable: 0, purgedMeanwhile: 1 });
  });

  it("waits for a withdrawal holding the subject's lock, then sees the purge", async () => {
    await pool.query("UPDATE template_pointers SET purged_at = NULL WHERE id IN ('t1', 't2')");
    const withdrawal = await pool.connect();
    await withdrawal.query("BEGIN");
    await withdrawal.query("SELECT cid FROM subjects WHERE cid = 'cid://infinitum/a' FOR UPDATE");

    const written: string[] = [];
    const run = resealLiveTemplates(pool, {
      async reseal(key: string) {
        written.push(key);
        return false;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(written).toEqual([]);
    await withdrawal.query("UPDATE template_pointers SET purged_at = now() WHERE id = 't1'");
    await withdrawal.query("COMMIT");
    withdrawal.release();

    const counts = await run;
    expect(written).toEqual(["templates/b"]);
    expect(counts).toMatchObject({ live: 2, alreadyCurrent: 1, purgedMeanwhile: 1 });
  });
});
