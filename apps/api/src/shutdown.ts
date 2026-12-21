// © Infinitum Corporation®. All rights reserved.
//
// Graceful stop for the API process. On SIGTERM (docker stop, a redeploy) or SIGINT the server stops taking new
// connections, lets in-flight requests finish so their audit entries commit, then closes the database pool. A stuck
// request cannot hold the process past `timeoutMs`; transactions that never committed roll back in PostgreSQL.

export interface ClosableServer {
  close(callback?: (error?: Error) => void): unknown;
  /** Node's http.Server has it: drop idle keep-alive sockets so close() is not held open by them. */
  closeIdleConnections?: () => void;
}

export interface ShutdownOptions {
  server: ClosableServer;
  pool: { end(): Promise<void> };
  /** Background work to wind down before the pool closes (the scheduled sweep and audit verification). */
  background?: { stop(): Promise<void> } | null;
  timeoutMs?: number;
  log?: (line: Record<string, unknown>) => void;
  exit?: (code: number) => void;
  /** Where signal handlers are registered. Defaults to the process. */
  on?: (signal: NodeJS.Signals, handler: () => void) => void;
  signals?: NodeJS.Signals[];
}

/** Registers the signal handlers and returns the stop function itself, so tests can call it directly. */
export function installGracefulShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  const exit = options.exit ?? ((code) => process.exit(code));
  // process.on, not once: a second SIGTERM during the stop would otherwise hit Node's default handler and kill the
  // process at once, cutting off requests whose audit entries are still committing. Repeats join the stop under way.
  const on = options.on ?? ((signal, handler) => process.on(signal, handler));
  let stopping: Promise<void> | null = null;

  const stop = (signal: string): Promise<void> => {
    if (stopping) return stopping;
    log({ level: "info", msg: "shutdown", signal });
    const timer = setTimeout(() => {
      log({ level: "error", msg: "shutdown timed out; in-flight requests were cut off", timeoutMs });
      exit(1);
    }, timeoutMs);
    timer.unref?.();
    // Asked to stop now, so no new run starts while requests drain. Its outcome is captured at once: a rejection left
    // unhandled while the server drains would trip Node's unhandled-rejection handler and kill the process mid-drain.
    let background: Promise<Error | null>;
    try {
      background = Promise.resolve(options.background?.stop()).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
    } catch (error) {
      background = Promise.resolve(error instanceof Error ? error : new Error(String(error)));
    }
    stopping = (async () => {
      let code = 0;
      try {
        await new Promise<void>((resolve, reject) => {
          options.server.close((error) => (error ? reject(error) : resolve()));
          options.server.closeIdleConnections?.();
        });
      } catch (error) {
        code = 1;
        log({ level: "error", msg: "server close failed", name: error instanceof Error ? error.name : typeof error });
      }
      const backgroundError = await background;
      if (backgroundError) {
        code = 1;
        log({ level: "error", msg: "background work did not stop cleanly", name: backgroundError.name });
      }
      try {
        await options.pool.end();
      } catch (error) {
        code = 1;
        log({ level: "error", msg: "database pool close failed", name: error instanceof Error ? error.name : typeof error });
      }
      clearTimeout(timer);
      log({ level: "info", msg: "stopped", code });
      exit(code);
    })();
    return stopping;
  };

  for (const signal of options.signals ?? ["SIGTERM", "SIGINT"]) on(signal, () => void stop(signal));
  return stop;
}
