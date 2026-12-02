// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { createPool } from "./pool.js";

describe("connection pool", () => {
  it("logs a dropped idle connection instead of crashing, without the driver message", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const pool = createPool("postgres://user:secret@db.invalid:5432/eidetic", (line) => lines.push(line));
    const error = Object.assign(new Error("terminating connection due to administrator command on db.invalid as user"), { code: "57P01" });
    expect(() => pool.emit("error", error)).not.toThrow();
    expect(lines).toEqual([{ level: "error", msg: "database connection lost", name: "Error", code: "57P01" }]);
    expect(JSON.stringify(lines)).not.toContain("db.invalid");
    expect(pool.options).toMatchObject({ max: 10, connectionTimeoutMillis: 10_000, idle_in_transaction_session_timeout: 60_000 });
    await pool.end();
  });
});
