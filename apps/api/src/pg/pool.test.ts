// © Infinitum Corporation®. All rights reserved.

import { EventEmitter } from "node:events";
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

  it("gives every client its own error listener, so a connection lost while a request holds it does not crash the process", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const pool = createPool("postgres://user:secret@db.invalid:5432/eidetic", (line) => lines.push(line));
    const client = new EventEmitter();
    pool.emit("connect", client);
    const error = Object.assign(new Error("Connection terminated unexpectedly on db.invalid"), { code: "57P01" });
    // An EventEmitter with no "error" listener throws, which in a real client is an uncaught exception.
    expect(() => client.emit("error", error)).not.toThrow();
    // Logged once, by the pool listener, when the client is idle; not a second time by the client's own listener.
    expect(lines).toEqual([]);
    await pool.end();
  });
});
