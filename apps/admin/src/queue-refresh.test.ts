// © Infinitum Corporation®. All rights reserved.
//
// The reviewer desk's background refresh of the review queue.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUEUE_REFRESH_MS, watchQueue } from "../../reviewer/src/refresh.js";

let page: EventTarget & { visibilityState: string };

function show(visibilityState: "visible" | "hidden") {
  page.visibilityState = visibilityState;
  page.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("review queue refresh", () => {
  it("reads the queue again on each interval, not at once", async () => {
    const refresh = vi.fn(async () => {});
    watchQueue(refresh);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3 * QUEUE_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("asks nothing while the tab is hidden, and catches up when it is shown", async () => {
    const refresh = vi.fn(async () => {});
    watchQueue(refresh);
    show("hidden");
    await vi.advanceTimersByTimeAsync(5 * QUEUE_REFRESH_MS);
    expect(refresh).not.toHaveBeenCalled();
    show("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not start a read while one is still running", async () => {
    let finish: () => void = () => {};
    const refresh = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    watchQueue(refresh);
    await vi.advanceTimersByTimeAsync(3 * QUEUE_REFRESH_MS);
    show("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(QUEUE_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("carries on after a read that fails", async () => {
    const refresh = vi.fn(async () => {
      throw new Error("Request failed (502)");
    });
    watchQueue(refresh);
    await vi.advanceTimersByTimeAsync(2 * QUEUE_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("stops once the desk is closed", async () => {
    const refresh = vi.fn(async () => {});
    const stop = watchQueue(refresh);
    stop();
    await vi.advanceTimersByTimeAsync(3 * QUEUE_REFRESH_MS);
    show("visible");
    expect(refresh).not.toHaveBeenCalled();
  });
});
