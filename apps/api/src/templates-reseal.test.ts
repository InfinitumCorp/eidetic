// © Infinitum Corporation®. All rights reserved.
// Runs everywhere with a scripted pool; templates-reseal.integration.test.ts covers a real Postgres.

import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { resealLiveTemplates, type Resealer } from "./templates-reseal.js";

interface Row {
  id: string;
  cid: string;
  store_key: string;
  purged: boolean;
}

function fakePool(rows: Row[], options: { failLockFor?: string } = {}) {
  const log: string[] = [];
  let released = 0;
  const client = {
    async query(sql: string, params?: unknown[]) {
      const text = sql.trim();
      log.push(text.split(/\s+/).slice(0, 2).join(" "));
      if (text.startsWith("SELECT cid FROM subjects")) {
        if (params?.[0] === options.failLockFor) throw new Error("lock timeout");
        return { rows: [] };
      }
      if (text.startsWith("SELECT store_key")) {
        const row = rows.find((candidate) => candidate.id === params?.[0] && !candidate.purged);
        return { rows: row ? [{ store_key: row.store_key }] : [] };
      }
      return { rows: [] };
    },
    release() {
      released += 1;
    },
  };
  const pool = {
    async query() {
      const live = rows.filter((row) => !row.purged).map(({ id, cid }) => ({ id, cid }));
      return { rows: live, rowCount: live.length };
    },
    async connect() {
      return client;
    },
  };
  return { pool: pool as unknown as Pool, log, released: () => released };
}

describe("resealLiveTemplates", () => {
  it("counts re-sealed, already current, unreadable and purged-meanwhile templates", async () => {
    const rows: Row[] = [
      { id: "t1", cid: "c1", store_key: "k1", purged: false },
      { id: "t2", cid: "c2", store_key: "k2", purged: false },
      { id: "t3", cid: "c3", store_key: "k3", purged: false },
      { id: "t4", cid: "c4", store_key: "k4", purged: false },
    ];
    const { pool, log, released } = fakePool(rows);
    const seen: string[] = [];
    const store: Resealer = {
      async reseal(key) {
        seen.push(key);
        if (key === "k1") {
          // A withdrawal purges t4 while t1 is being re-sealed; t4 must be left alone.
          rows[3]!.purged = true;
          return true;
        }
        if (key === "k2") return false;
        throw new Error("sealed under a key this process lacks");
      },
    };
    const counts = await resealLiveTemplates(pool, store);
    expect(counts).toEqual({ live: 4, resealed: 1, alreadyCurrent: 1, unreadable: 1, purgedMeanwhile: 1 });
    expect(seen).toEqual(["k1", "k2", "k3"]);
    expect(log.filter((entry) => entry === "COMMIT").length).toBe(4);
    expect(log).not.toContain("ROLLBACK");
    expect(released()).toBe(4);
  });

  it("rolls back, releases the connection and stops when a subject cannot be locked", async () => {
    const rows: Row[] = [
      { id: "t1", cid: "c1", store_key: "k1", purged: false },
      { id: "t2", cid: "c2", store_key: "k2", purged: false },
    ];
    const { pool, log, released } = fakePool(rows, { failLockFor: "c1" });
    const seen: string[] = [];
    await expect(
      resealLiveTemplates(pool, {
        async reseal(key) {
          seen.push(key);
          return true;
        },
      }),
    ).rejects.toThrow(/lock timeout/);
    expect(seen).toEqual([]);
    expect(log).toContain("ROLLBACK");
    expect(released()).toBe(1);
  });

  it("does nothing when no template is live", async () => {
    const { pool } = fakePool([{ id: "t1", cid: "c1", store_key: "k1", purged: true }]);
    const counts = await resealLiveTemplates(pool, {
      async reseal() {
        throw new Error("must not be called");
      },
    });
    expect(counts).toEqual({ live: 0, resealed: 0, alreadyCurrent: 0, unreadable: 0, purgedMeanwhile: 0 });
  });
});
