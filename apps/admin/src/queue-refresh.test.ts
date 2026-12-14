// © Infinitum Corporation®. All rights reserved.
//
// The reviewer desk's background refresh of the review queue.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { confirmableCid, QUEUE_REFRESH_MS, watchQueue, withReread } from "../../reviewer/src/refresh.js";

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

describe("open review re-read", () => {
  type Review = { reviewId: string; status: "pending" | "decided" };
  const waiting: Review = { reviewId: "r1", status: "pending" };
  const decided: Review = { reviewId: "r1", status: "decided" };

  it("shows a decision made elsewhere", () => {
    expect(withReread(waiting, decided, "r1")).toBe(decided);
  });

  it("never puts a decided review back to waiting", () => {
    expect(withReread(decided, waiting, "r1")).toBe(decided);
  });

  it("is dropped once another review is selected or shown, or the panel is cleared", () => {
    const other: Review = { reviewId: "r2", status: "pending" };
    expect(withReread(waiting, decided, "r2")).toBe(waiting);
    expect(withReread(other, decided, "r1")).toBe(other);
    expect(withReread(null, decided, "r1")).toBeNull();
  });

  it("keeps a selected candidate only while their consent covers the search", () => {
    const candidates = [
      { cid: "a", consentStatus: "granted" },
      { cid: "b" },
      { cid: "c", consentStatus: "withdrawn" },
      { cid: "d", consentStatus: "expired" },
    ];
    expect(["a", "b", "c", "d", "gone", null].map((cid) => confirmableCid(candidates, cid))).toEqual(["a", "b", null, null, null, null]);
  });
});
