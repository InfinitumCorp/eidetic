// © Infinitum Corporation®. All rights reserved.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SWEEP_ACTOR, startConsentSweepSchedule } from "./consent-schedule.js";
import { readIntervalHours } from "./env.js";
import { FIRST_RUN_MS } from "./periodic.js";

const HOUR = 60 * 60 * 1000;
const nothing = { checkedAt: "2026-12-10T00:00:00.000Z", purged: [] };

describe("scheduled consent sweep", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("sweeps shortly after the start, then every interval, as the system actor", async () => {
    const sweepLapsedConsent = vi.fn(async () => ({ ...nothing, purged: [{ cid: "cid://infinitum/someone", seq: 7, hash: "h" }] }));
    const lines: Record<string, unknown>[] = [];
    const schedule = startConsentSweepSchedule({ service: { sweepLapsedConsent }, intervalHours: 6, log: (line) => lines.push(line) });

    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS - 1);
    expect(sweepLapsedConsent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sweepLapsedConsent).toHaveBeenCalledWith(SWEEP_ACTOR);
    await vi.advanceTimersByTimeAsync(6 * HOUR);
    expect(sweepLapsedConsent).toHaveBeenCalledTimes(2);

    expect(lines[0]).toEqual({ level: "info", msg: "consent sweep", purged: 1, auditSeqs: [7] });
    expect(JSON.stringify(lines)).not.toContain("cid://");
    await schedule.stop();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(sweepLapsedConsent).toHaveBeenCalledTimes(2);
  });

  it("a failed sweep is logged and the next one still runs", async () => {
    const sweepLapsedConsent = vi.fn(async () => nothing).mockRejectedValueOnce(new TypeError("cid://infinitum/someone"));
    const lines: Record<string, unknown>[] = [];
    const schedule = startConsentSweepSchedule({ service: { sweepLapsedConsent }, intervalHours: 1, log: (line) => lines.push(line) });
    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS + HOUR);
    expect(sweepLapsedConsent).toHaveBeenCalledTimes(2);
    expect(lines[0]).toEqual({ level: "error", msg: "consent sweep failed", error: "TypeError" });
    await schedule.stop();
  });

  it("never overlaps itself, and stop() waits for the sweep that is running", async () => {
    let finish = () => {};
    const sweepLapsedConsent = vi.fn(() => new Promise<typeof nothing>((resolve) => (finish = () => resolve(nothing))));
    const schedule = startConsentSweepSchedule({ service: { sweepLapsedConsent }, intervalHours: 1, log: () => {} });
    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS + 5 * HOUR);
    expect(sweepLapsedConsent).toHaveBeenCalledTimes(1);

    let done = false;
    const stopping = schedule.stop().then(() => void (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    finish();
    await stopping;
    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(sweepLapsedConsent).toHaveBeenCalledTimes(1);
  });

  it("reads the interval: off unless set, whole hours up to 30 days", () => {
    const read = (value: string | undefined) => readIntervalHours("CONSENT_SWEEP_INTERVAL_HOURS", value);
    expect(read(undefined)).toBe(0);
    expect(read("  ")).toBe(0);
    expect(read("0")).toBe(0);
    expect(read("24")).toBe(24);
    for (const bad of ["-1", "1.5", "daily", "721"]) expect(() => read(bad)).toThrow(/CONSENT_SWEEP_INTERVAL_HOURS/);
  });
});
