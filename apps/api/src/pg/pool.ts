// © Infinitum Corporation®. All rights reserved.

import pg, { type Pool, type PoolClient } from "pg";

pg.types.setTypeParser(20, (value) => Number(value));

/**
 * The API's connection pool.
 * - An idle connection that drops (a database restart or failover) makes the pool emit "error". Unhandled, that event
 *   would crash the process; it is logged instead, and the pool opens a fresh connection on the next query.
 * - A connection that drops while a request holds it (between two queries of a transaction) makes that client emit
 *   "error", and pg-pool listens only while a client is idle. Every client gets its own listener, so the process does
 *   not crash; the request's next query fails, its transaction rolls back, and release(error) discards the client.
 * - A request waits at most 10 s for a free connection, then fails closed instead of hanging.
 * - A session left idle inside a transaction for a minute is ended by PostgreSQL, so a stuck request cannot hold the
 *   audit lock or a subject's row lock for everyone else. Its transaction rolls back.
 */
export function createPool(connectionString: string, log: (line: Record<string, unknown>) => void = (line) => console.error(JSON.stringify(line))): Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 10_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  // Name and code only: a driver message can carry the host or user name.
  pool.on("error", (error: Error & { code?: string }) => log({ level: "error", msg: "database connection lost", name: error.name, code: error.code ?? null }));
  // Silent on purpose: an idle client's drop is already logged by the pool listener above, and a held client's drop
  // surfaces as the request's next query failing. This listener only keeps the "error" event from being uncaught.
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  return pool;
}

export type Sql = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

export function asSql(source: Pool | PoolClient): Sql {
  return {
    async query(text, params) {
      const result = await source.query(text, (params ?? []) as never[]);
      return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount };
    },
  };
}
