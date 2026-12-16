// © Infinitum Corporation®. All rights reserved.
//
// The API check both desks (admin and reviewer) make when they load.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as admin from "./health.js";
import * as reviewer from "../../reviewer/src/health.js";

const up = () => new Response(JSON.stringify({ ok: true, demoMode: true }), { status: 200 });
const desks: [string, typeof admin][] = [
  ["admin", admin],
  ["reviewer", reviewer],
];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(desks)("%s desk API check", (_name, desk) => {
  function watch(fetchImpl: (path: string, init?: RequestInit) => Promise<Response>) {
    const fetched = vi.fn(fetchImpl);
    vi.stubGlobal("fetch", fetched);
    const onUp = vi.fn();
    const onDown = vi.fn();
    const stop = desk.watchHealth(onUp, onDown);
    return { fetched, onUp, onDown, stop };
  }

  it("reports an API that answers once, and does not ask again", async () => {
    const { fetched, onUp, onDown } = watch(async () => up());
    await vi.advanceTimersByTimeAsync(10 * desk.HEALTH_RETRY_MS);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(fetched.mock.calls[0]![0]).toBe("/v1/health");
    expect(onUp).toHaveBeenCalledWith({ ok: true, demoMode: true });
    expect(onDown).not.toHaveBeenCalled();
  });

  it("keeps asking while the API is unreachable, unhealthy or replaced by a page, until it answers", async () => {
    const replies: (() => Promise<Response>)[] = [
      async () => {
        throw new TypeError("Failed to fetch");
      },
      async () => new Response(JSON.stringify({ ok: false, db: "down" }), { status: 503 }),
      async () => new Response("<html>Bad gateway</html>", { status: 200 }),
      async () => new Response("null", { status: 200 }),
      async () => up(),
    ];
    const { fetched, onUp, onDown } = watch(() => replies.shift()!());
    await vi.advanceTimersByTimeAsync(0);
    expect(onDown).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * desk.HEALTH_RETRY_MS);
    expect(onUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * desk.HEALTH_RETRY_MS);
    expect(fetched).toHaveBeenCalledTimes(5);
    expect(onUp).toHaveBeenCalledTimes(1);
  });

  it("gives up on a check that hangs and tries again", async () => {
    let calls = 0;
    const { onUp, onDown } = watch((_path, init) => {
      if (++calls > 1) return Promise.resolve(up());
      return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    await vi.advanceTimersByTimeAsync(desk.HEALTH_TIMEOUT_MS);
    expect(onDown).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(desk.HEALTH_RETRY_MS);
    expect(onUp).toHaveBeenCalledTimes(1);
  });

  it("stops asking, and reports nothing more, once the desk is closed", async () => {
    let answer: (response: Response) => void = () => {};
    const { fetched, onUp, onDown, stop } = watch(() => new Promise((resolve) => (answer = resolve)));
    stop();
    answer(up());
    await vi.advanceTimersByTimeAsync(10 * desk.HEALTH_RETRY_MS);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(onUp).not.toHaveBeenCalled();
    expect(onDown).not.toHaveBeenCalled();
  });
});
