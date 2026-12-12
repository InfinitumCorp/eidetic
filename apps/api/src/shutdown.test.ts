// © Infinitum Corporation®. All rights reserved.

import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installGracefulShutdown } from "./shutdown.js";

describe("graceful shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes the server, then the pool, then exits 0, once per process", async () => {
    const order: string[] = [];
    const handlers = new Map<string, () => void>();
    const exit = vi.fn((code: number) => void order.push(`exit ${code}`));
    const stop = installGracefulShutdown({
      server: { close: (done) => { order.push("server"); done?.(); } },
      pool: { end: async () => void order.push("pool") },
      exit,
      log: () => undefined,
      on: (signal, handler) => handlers.set(signal, handler),
    });
    expect([...handlers.keys()]).toEqual(["SIGTERM", "SIGINT"]);
    await Promise.all([stop("SIGTERM"), stop("SIGINT")]);
    expect(order).toEqual(["server", "pool", "exit 0"]);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("keeps its handlers for repeated signals, so a second SIGTERM joins the stop instead of killing the process", () => {
    const on = vi.spyOn(process, "on").mockImplementation(() => process);
    const once = vi.spyOn(process, "once").mockImplementation(() => process);
    try {
      installGracefulShutdown({ server: { close: (done) => done?.() }, pool: { end: async () => undefined }, exit: () => undefined, log: () => undefined });
      expect(on.mock.calls.map(([signal]) => signal)).toEqual(["SIGTERM", "SIGINT"]);
      expect(once).not.toHaveBeenCalled();
    } finally {
      on.mockRestore();
      once.mockRestore();
    }
  });

  it("waits for an in-flight request before closing the pool", async () => {
    const order: string[] = [];
    let finish: () => void = () => undefined;
    const server = createServer((_req, res) => {
      order.push("request started");
      finish = () => {
        order.push("request finished");
        res.end("ok");
      };
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const response = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    await vi.waitFor(() => expect(order).toContain("request started"));

    const stopped = installGracefulShutdown({
      server,
      pool: { end: async () => void order.push("pool closed") },
      exit: (code) => void order.push(`exit ${code}`),
      log: () => undefined,
      on: () => undefined,
    })("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).not.toContain("pool closed");
    finish();
    await stopped;
    expect(await response).toBe("ok");
    expect(order).toEqual(["request started", "request finished", "pool closed", "exit 0"]);
  });

  it("exits 1 when a request holds the process past the timeout", async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const lines: Array<Record<string, unknown>> = [];
    void installGracefulShutdown({
      server: { close: () => undefined },
      pool: { end: async () => undefined },
      exit,
      timeoutMs: 5_000,
      log: (line) => void lines.push(line),
      on: () => undefined,
    })("SIGTERM");
    vi.advanceTimersByTime(5_001);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.some((line) => String(line.msg).includes("timed out"))).toBe(true);
  });

  it("stops background work at once and closes the pool only after it finishes", async () => {
    const order: string[] = [];
    let finish: () => void = () => undefined;
    const stopped = installGracefulShutdown({
      server: { close: (done) => done?.() },
      pool: { end: async () => void order.push("pool") },
      background: {
        stop: () => {
          order.push("background asked to stop");
          return new Promise<void>((resolve) => (finish = resolve));
        },
      },
      exit: (code) => void order.push(`exit ${code}`),
      log: () => undefined,
      on: () => undefined,
    })("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["background asked to stop"]);
    finish();
    await stopped;
    expect(order).toEqual(["background asked to stop", "pool", "exit 0"]);
  });

  it("survives background work that fails while requests are still draining, then exits 1", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const order: string[] = [];
      let drained: () => void = () => undefined;
      const lines: Record<string, unknown>[] = [];
      const stopped = installGracefulShutdown({
        server: { close: (done) => void (drained = () => done?.()) },
        pool: { end: async () => void order.push("pool") },
        background: { stop: () => Promise.reject(new Error("sweep failed")) },
        exit: (code) => void order.push(`exit ${code}`),
        log: (line) => void lines.push(line),
        on: () => undefined,
      })("SIGTERM");
      // Let Node's unhandled-rejection check run while the server is still draining.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      expect(order).toEqual([]);
      drained();
      await stopped;
      expect(order).toEqual(["pool", "exit 1"]);
      expect(lines.some((line) => line.msg === "background work did not stop cleanly")).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("still exits when stopping background work throws at once", async () => {
    const exit = vi.fn();
    await installGracefulShutdown({
      server: { close: (done) => done?.() },
      pool: { end: async () => undefined },
      background: {
        stop: () => {
          throw new Error("not started");
        },
      },
      exit,
      log: () => undefined,
      on: () => undefined,
    })("SIGTERM");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("still exits, with code 1, when the pool fails to close", async () => {
    const exit = vi.fn();
    await installGracefulShutdown({
      server: { close: (done) => done?.() },
      pool: { end: async () => Promise.reject(new Error("boom")) },
      exit,
      log: () => undefined,
      on: () => undefined,
    })("SIGTERM");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
