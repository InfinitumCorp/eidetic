// © Infinitum Corporation®. All rights reserved.

import { mkdtemp, rm, stat, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_RUN_MS } from "./periodic.js";
import { checkTemplateStore, type TemplateCheckReport } from "./templates-check.js";
import { startTemplateCheckSchedule } from "./templates-schedule.js";

const HOUR = 60 * 60 * 1000;

const clean: TemplateCheckReport = {
  ok: true,
  live: 2,
  readable: 2,
  missing: 0,
  unreadable: 0,
  purgedStillStored: 0,
  unknownFiles: 0,
  partialWrites: 0,
  tooRecent: 0,
  unrecognised: 0,
  deleted: 0,
};

describe("scheduled template store check", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("logs a clean store as info, drift as an error, and a failed run is tried again", async () => {
    const check = vi
      .fn<() => Promise<TemplateCheckReport>>()
      .mockResolvedValueOnce(clean)
      .mockResolvedValueOnce({ ...clean, ok: false, readable: 1, missing: 1 })
      .mockRejectedValueOnce(new TypeError("database"))
      .mockResolvedValue(clean);
    const lines: Array<Record<string, unknown>> = [];
    const schedule = startTemplateCheckSchedule({ check, intervalHours: 1, log: (line) => lines.push(line) });

    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS + 2 * HOUR);
    expect(lines.map((line) => [line.level, line.msg])).toEqual([
      ["info", "template store matches the database"],
      ["error", "TEMPLATE STORE DOES NOT MATCH THE DATABASE"],
      ["error", "template check could not run"],
    ]);
    expect(lines[1]).toMatchObject({ live: 2, missing: 1 });
    await schedule.stop();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("only reads: a leftover file is reported and left where it is", async () => {
    vi.useRealTimers();
    const root = await mkdtemp(path.join(tmpdir(), "eidetic-templates-schedule-"));
    try {
      const file = path.join(root, "templates", "orphan");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "x");
      const old = new Date(Date.now() - 2 * HOUR);
      await utimes(file, old, old);
      const report = await checkTemplateStore({
        db: { query: async () => ({ rows: [] }) },
        store: { get: async () => new Uint8Array() },
        root,
      });
      vi.useFakeTimers();
      const lines: Array<Record<string, unknown>> = [];
      const schedule = startTemplateCheckSchedule({ check: async () => report, intervalHours: 1, log: (line) => lines.push(line) });
      await vi.advanceTimersByTimeAsync(FIRST_RUN_MS);
      await schedule.stop();
      expect(lines[0]).toMatchObject({ level: "error", unknownFiles: 1, deleted: 0 });
      expect(JSON.stringify(lines[0])).not.toContain("orphan");
      vi.useRealTimers();
      expect((await stat(file)).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
