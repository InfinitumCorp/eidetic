// © Infinitum Corporation®. All rights reserved.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAuditAnchor } from "@eidetic/audit";
import { createMemoryRuntime, seedReferenceData } from "@eidetic/pipeline";
import { startAuditVerifySchedule } from "./audit-schedule.js";
import { FIRST_RUN_MS } from "./periodic.js";

const HOUR = 60 * 60 * 1000;

describe("scheduled audit verification", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("logs the head as an anchor the log verifies against, and shouts when the chain breaks", async () => {
    const runtime = createMemoryRuntime();
    await seedReferenceData(runtime.repos, { demoMode: true });
    const admin = (await runtime.repos.actors.get("actor-admin"))!;
    await runtime.service.recordAssistantCall(admin, "@search");
    await runtime.service.recordAssistantCall(admin, "@search");
    const lines: Array<Record<string, unknown>> = [];
    const schedule = startAuditVerifySchedule({ service: runtime.service, intervalHours: 1, log: (line) => lines.push(line) });

    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS);
    expect(lines[0]).toMatchObject({ level: "info", msg: "audit chain verified", entries: 2 });
    const anchor = parseAuditAnchor(String(lines[0].anchor))!;
    expect(anchor.seq).toBe(2);
    expect((await runtime.repos.audit.verify([anchor])).ok).toBe(true);

    runtime.db.auditEntries[0].actorId = "someone-else";
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(lines[1]).toMatchObject({ level: "error", msg: "AUDIT CHAIN FAILED VERIFICATION" });
    expect(lines[1].errors).toContain("seq 1 entry hash mismatch");
    await schedule.stop();
  });

  it("an empty log has no anchor, and a failed read is logged and tried again", async () => {
    const runtime = createMemoryRuntime();
    const verifyAudit = vi.fn(() => runtime.service.verifyAudit()).mockRejectedValueOnce(new TypeError("database"));
    const lines: Array<Record<string, unknown>> = [];
    const schedule = startAuditVerifySchedule({ service: { verifyAudit }, intervalHours: 1, log: (line) => lines.push(line) });
    await vi.advanceTimersByTimeAsync(FIRST_RUN_MS + HOUR);
    expect(lines).toEqual([
      { level: "error", msg: "audit verification could not run", error: "TypeError" },
      { level: "info", msg: "audit chain verified", entries: 0, anchor: null },
    ]);
    await schedule.stop();
  });
});
