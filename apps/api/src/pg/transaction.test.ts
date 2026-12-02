// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { EideticError } from "@eidetic/contracts";
import { createEphemeralEd25519Signer } from "@eidetic/audit";
import { withTransaction } from "./stores.js";

/** A pool with one fake client that records its queries and how it was released. */
function fakePool(failRollback: boolean) {
  const queries: string[] = [];
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql === "ROLLBACK" && failRollback) throw new Error("Connection terminated unexpectedly");
      return { rows: [], rowCount: 0 };
    },
    release: (error?: unknown) => {
      released.push(error);
    },
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries, released };
}

describe("withTransaction", () => {
  const refusal = () => new EideticError("REVIEW_ALREADY_DECIDED", "This review already has a human decision.", 409, false);

  it("rolls back, rethrows the refusal and returns a healthy connection to the pool", async () => {
    const { pool, queries, released } = fakePool(false);
    await expect(withTransaction(pool, async () => { throw refusal(); }, createEphemeralEd25519Signer())).rejects.toMatchObject({ code: "REVIEW_ALREADY_DECIDED" });
    expect(queries).toEqual(["BEGIN", "ROLLBACK"]);
    expect(released).toEqual([undefined]);
  });

  it("keeps the original error when the rollback fails, and discards the connection", async () => {
    const { pool, released } = fakePool(true);
    await expect(withTransaction(pool, async () => { throw refusal(); }, createEphemeralEd25519Signer())).rejects.toMatchObject({ code: "REVIEW_ALREADY_DECIDED" });
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
  });
});
