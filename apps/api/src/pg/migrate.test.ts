// © Infinitum Corporation®. All rights reserved.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createMemoryRuntime } from "@eidetic/pipeline";
import { migrate } from "./migrate.js";

const dir = mkdtempSync(join(tmpdir(), "eidetic-migrate-"));
writeFileSync(join(dir, "001_one.sql"), "SELECT 'one';");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A pool with one fake connection: `fail` names statements that throw, `released` records what release() got. */
function fakePool(fail: (text: string) => Error | null) {
  const released: unknown[] = [];
  const client = {
    query: async (text: string) => {
      const error = fail(text);
      if (error) throw error;
      return { rows: [], rowCount: 0 };
    },
    release: (error?: unknown) => void released.push(error),
  };
  return { pool: { connect: async () => client } as unknown as Pool, released };
}

describe("migrate", () => {
  it("reports the migration's own error when the rollback fails too", async () => {
    const { pool, released } = fakePool((text) =>
      text.startsWith("SELECT 'one'") ? new Error("syntax error in 001") : text === "ROLLBACK" ? new Error("connection lost") : null,
    );
    await expect(migrate(pool, dir)).rejects.toThrow(/syntax error in 001/);
    expect(released).toEqual([undefined]);
  });

  it("destroys the connection instead of pooling it when the advisory unlock fails", async () => {
    const unlock = new Error("unlock failed");
    const { pool, released } = fakePool((text) => (text.includes("pg_advisory_unlock") ? unlock : null));
    await migrate(pool, dir);
    expect(released).toEqual([unlock]);
  });
});

describe("actor insert", () => {
  it("keeps the first actor when two first sign-ins insert the same id", async () => {
    const { repos } = createMemoryRuntime();
    const actor = { id: "cid:new-person", displayName: "New Person", role: "operator" as const };
    await Promise.all([repos.actors.insert({ ...actor, tokenHash: "a" }), repos.actors.insert({ ...actor, tokenHash: "b" })]);
    expect(await repos.actors.findByTokenHash("a")).toMatchObject({ id: actor.id });
    expect(await repos.actors.findByTokenHash("b")).toBeNull();
  });
});
