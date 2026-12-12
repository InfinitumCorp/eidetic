// © Infinitum Corporation®. All rights reserved.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_RUN_MS, MAX_TIMER_MS, startPeriodic } from "./periodic.js";

const HOUR = 60 * 60 * 1000;

describe("startPeriodic", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("waits the full interval when it is longer than one Node timer can hold (720 hours)", async () => {
    expect(720 * HOUR).toBeGreaterThan(MAX_TIMER_MS);
    const task = vi.fn(async () => {});
    const periodic = startPeriodic(task, 720);
    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS);
    expect(task).toHaveBeenCalledTimes(1);
    // Before the fix, the second run came 1 ms later and then ran back to back.
    await vi.advanceTimersByTimeAsync(1000);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MAX_TIMER_MS);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(720 * HOUR - MAX_TIMER_MS - 1000 - 1);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(2);
    await periodic.stop();
  });

  it("stopping during a chained wait prevents the next run", async () => {
    const task = vi.fn(async () => {});
    const periodic = startPeriodic(task, 720);
    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS + MAX_TIMER_MS + 1);
    await periodic.stop();
    await vi.advanceTimersByTimeAsync(720 * HOUR);
    expect(task).toHaveBeenCalledTimes(1);
  });
});
