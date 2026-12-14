// © Infinitum Corporation®. All rights reserved.

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { syntheticFixture } from "@eidetic/matcher";
import { readEnv } from "../env.js";
import { createPgRuntime } from "../runtime.js";
import { migrate } from "./migrate.js";

const url = process.env.DATABASE_URL_TEST ?? "postgres://eidetic:eidetic@127.0.0.1:5432/eidetic_test";

async function canConnect(): Promise<boolean> {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

const live = await canConnect();

describe.skipIf(!live)("postgres pipeline", () => {
  const pool = new Pool({ connectionString: url });
  // Demo keys and templates go here, never into the checkout's data/ directory.
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "eidetic-it-"));

  afterAll(async () => {
    await pool.end();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("migrates, records a consented match, and rejects audit updates", async () => {
    await pool.query("DROP SCHEMA public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await pool.query("GRANT ALL ON SCHEMA public TO eidetic");
    await pool.query("GRANT ALL ON SCHEMA public TO public");
    const env = readEnv();
    env.databaseUrl = url;
    env.demoMode = true;
    env.migrationsDir = path.resolve(process.cwd(), "apps/api/migrations");
    env.biometricStorePath = path.join(dataDir, "templates");
    env.demoKeyPath = path.join(dataDir, "audit-ed25519.pem");
    env.demoInf512KeyPath = path.join(dataDir, "inf512-master.key");
    env.demoTemplateKeyPath = path.join(dataDir, "template-sealing.key");
    env.geoSettingsPath = path.join(dataDir, "settings.json");
    // Two instances booting at once: the advisory lock serializes them and every migration applies once.
    await Promise.all([migrate(pool, env.migrationsDir), migrate(pool, env.migrationsDir)]);
    const applied = await pool.query("SELECT id FROM schema_migrations");
    expect(new Set(applied.rows.map((row) => row.id)).size).toBe(applied.rowCount);
    const runtime = await createPgRuntime(env, pool);
    const admin = await runtime.repos.actors.get("actor-admin");
    const operator = await runtime.repos.actors.get("actor-operator");
    const reviewer = await runtime.repos.actors.get("actor-reviewer");
    if (!admin || !operator || !reviewer) throw new Error("actors missing");
    // Two first sign-ins of a new person insert the same actor at once: neither fails, the first row stays.
    const newcomer = { id: "cid:pg-first-sign-in", displayName: "First Sign-in", role: "operator" as const };
    await Promise.all([
      runtime.repos.actors.insert({ ...newcomer, tokenHash: "pg-first-a" }),
      runtime.repos.actors.insert({ ...newcomer, tokenHash: "pg-first-b" }),
    ]);
    expect(await runtime.repos.actors.get(newcomer.id)).toMatchObject({ id: newcomer.id });
    // Two evaluations of one new release id at once: the second waits for the first and is handed what it replaced.
    const one = "cid://infinitum/one";
    const replaced = await Promise.all(
      ["pg-a", "pg-b"].map((id) =>
        runtime.service.runBias(admin, "pg-release", [{ id, group: "cohort-a", expectedCid: one, predictedCid: id === "pg-a" ? one : null, confidence: 0.9 }]),
      ),
    );
    const biasEntries = (await runtime.service.listAudit()).filter((entry) => entry.action === "bias_evaluation");
    expect(replaced).toHaveLength(2);
    expect(biasEntries.filter((entry) => entry.attestation.replacedReportHash)).toHaveLength(1);
    await runtime.service.enroll({
      actor: admin,
      cid: "cid://infinitum/fixture-avery-quinn",
      displayName: "Avery Quinn",
      image: syntheticFixture("avery-quinn"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    const search = await runtime.service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    expect(search.finalDecision).toBeNull();
    const recent = await runtime.repos.searches.countSince(operator.id, new Date(Date.now() - 60 * 60 * 1000).toISOString());
    expect(recent).toMatchObject({ counted: 1, rateLimited: 0 });
    expect(Date.parse(recent.oldestCountedAt ?? "")).toBeGreaterThan(Date.now() - 60 * 60 * 1000);
    const pendingBefore = await runtime.repos.reviews.countPending();
    expect(pendingBefore).toBe((await runtime.repos.reviews.list("pending")).length);
    expect(pendingBefore).toBeGreaterThan(0);
    await runtime.service.decide({
      actor: reviewer,
      reviewId: search.reviewId,
      decision: "confirm",
      selectedCid: "cid://infinitum/fixture-avery-quinn",
      // Long enough to be cut for the audit log, with an emoji right where the cut falls: the jsonb insert must not
      // receive half of it.
      notes: `${"Postgres round trip confirmed by a person".padEnd(496, " ok")}\u{1F600} and more after the cut.`,
    });
    expect(await runtime.repos.reviews.countPending()).toBe(pendingBefore - 1);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
    const confirmed = (await runtime.service.pageAudit({ action: "review", limit: 1 })).entries[0];
    expect(confirmed.attestation.notes?.endsWith(" ok...") || confirmed.attestation.notes?.endsWith("...")).toBe(true);
    expect(confirmed.attestation.notes).not.toContain("\u{1F600}");
    const all = await runtime.service.listAudit();
    const newest = await runtime.service.pageAudit({ limit: 1 });
    expect(newest.entries.map((entry) => entry.seq)).toEqual([all.at(-1)?.seq]);
    expect(newest.nextBefore).toBe(all.at(-1)?.seq);
    const older = await runtime.service.pageAudit({ limit: 500, beforeSeq: newest.nextBefore ?? undefined });
    expect(older.entries).toHaveLength(all.length - 1);
    expect(older.nextBefore).toBeNull();
    const reviews = await runtime.service.pageAudit({ action: "review" });
    expect(reviews.entries.length).toBeGreaterThan(0);
    expect(reviews.entries.every((entry) => entry.action === "review")).toBe(true);
    // Actor and time filters agree with the same filters over the whole log.
    const since = all[1].recordedAt;
    const until = all.at(-1)!.recordedAt;
    const filtered = await runtime.service.pageAudit({ limit: 500, actorId: reviewer.id, recordedFrom: since, recordedBefore: until });
    expect(filtered.entries.map((entry) => entry.seq)).toEqual(
      all
        .filter((entry) => entry.actorId === reviewer.id && entry.recordedAt >= since && entry.recordedAt < until)
        .map((entry) => entry.seq)
        .reverse(),
    );
    expect((await runtime.service.pageAudit({ limit: 500, actorId: reviewer.id })).entries.length).toBeGreaterThan(0);
    await expect(pool.query("UPDATE audit_entries SET actor_id = 'tampered'")).rejects.toThrow(/append-only/);

    // Each checkpoint stores the Merkle frontier after it, and it cannot be changed afterwards.
    const frontiers = await pool.query("SELECT through_seq, leaf_count, frontier FROM audit_checkpoints ORDER BY through_seq ASC");
    expect(frontiers.rows.every((row) => row.frontier && row.frontier.size === Number(row.leaf_count))).toBe(true);
    await expect(pool.query("UPDATE audit_checkpoints SET frontier = NULL")).rejects.toThrow(/append-only/);
    // A log written before migration 009 has no frontier on its head: the next append reads every hash once and
    // stores a frontier again, and the chain still verifies.
    await pool.query("ALTER TABLE audit_checkpoints DISABLE TRIGGER audit_checkpoints_guard");
    await pool.query("UPDATE audit_checkpoints SET frontier = NULL");
    await pool.query("ALTER TABLE audit_checkpoints ENABLE TRIGGER audit_checkpoints_guard");
    await runtime.service.exportAudit(admin);
    const healed = await pool.query("SELECT leaf_count, frontier FROM audit_checkpoints ORDER BY through_seq DESC LIMIT 1");
    expect(healed.rows[0].frontier.size).toBe(Number(healed.rows[0].leaf_count));
    expect((await runtime.service.verifyAudit()).ok).toBe(true);

    // Consent expiry round trip: stored, read back, and honoured by the eligibility query.
    const jordan = "cid://infinitum/fixture-jordan-blake";
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await runtime.service.enroll({
      actor: admin,
      cid: jordan,
      displayName: "Jordan Blake",
      image: syntheticFixture("jordan-blake"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"], expiresAt }],
    });
    const [stored] = await runtime.repos.consents.listForSubject(jordan);
    expect(stored.expiresAt).toBe(expiresAt);
    // A second instance inserting a CID that is already stored is told so; no unique violation, nothing overwritten.
    const jordanRow = await runtime.repos.subjects.get(jordan);
    expect(await runtime.repos.subjects.insert({ ...jordanRow!, displayName: "Someone Else" })).toBe(false);
    expect((await runtime.repos.subjects.get(jordan))?.displayName).toBe("Jordan Blake");
    const eligibleNow = await runtime.repos.consents.listEligible("record_reconciliation", "workforce_records", "consent", new Date().toISOString());
    expect(eligibleNow.map((subject) => subject.cid)).toContain(jordan);
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const eligibleLater = await runtime.repos.consents.listEligible("record_reconciliation", "workforce_records", "consent", later);
    expect(eligibleLater.map((subject) => subject.cid)).not.toContain(jordan);
    await expect(pool.query("UPDATE consents SET expires_at = granted_at WHERE cid = $1", [jordan])).rejects.toThrow(
      /consents_expiry_after_grant/,
    );

    // Per-purpose withdrawal: one purpose goes, the other stays, and the template stays sealed.
    const casey = "cid://infinitum/fixture-casey-morgan";
    await runtime.service.enroll({
      actor: admin,
      cid: casey,
      displayName: "Casey Morgan",
      image: syntheticFixture("casey-morgan"),
      legalBasis: "consent",
      purposes: [
        { purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] },
        { purposeCode: "access_control", datasetIds: ["facility_access"] },
      ],
    });
    const partial = await runtime.service.withdrawPurpose(admin, casey, "access_control");
    expect(partial.status).toBe("active");
    expect(partial.template.present).toBe(true);
    expect(partial.consents.find((consent) => consent.purposeCode === "access_control")?.status).toBe("withdrawn");
    expect(partial.consents.find((consent) => consent.purposeCode === "record_reconciliation")?.status).toBe("granted");
    expect(await runtime.repos.consents.withdrawPurpose(casey, "access_control", new Date().toISOString())).toBe(0);
    const full = await runtime.service.withdrawPurpose(admin, casey, "record_reconciliation");
    expect(full.status).toBe("withdrawn");
    expect(full.template.present).toBe(false);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);

    // The subject list reads in bulk and shows each person exactly as their own record does.
    const listed = await runtime.service.listSubjects();
    for (const cid of [casey, jordan, "cid://infinitum/fixture-avery-quinn"]) {
      expect(listed.find((subject) => subject.cid === cid)).toEqual((await runtime.service.subjectAccess(admin, cid)).subject);
    }

    // The access report reads only this person's entries through the indexes, and finds what a full scan finds.
    const avery = "cid://infinitum/fixture-avery-quinn";
    const report = await runtime.service.subjectAccess(admin, avery);
    const expected: number[] = [];
    for (const entry of await runtime.service.listAudit()) {
      if (entry.seq >= report.audit.seq) break;
      const searchId = entry.attestation.searchId;
      const candidate =
        (entry.action === "search" || entry.action === "review") &&
        searchId !== undefined &&
        (await runtime.repos.candidates.listForSearch(searchId)).some((item) => item.cid === avery);
      if (entry.attestation.subjectCid === avery || candidate) expected.push(entry.seq);
    }
    expect(report.activity.map((item) => item.seq)).toEqual(expected);
    expect(report.activity.some((item) => item.action === "review" && item.decision === "confirm")).toBe(true);
    expect(report.activity.some((item) => item.involvement === "candidate")).toBe(true);

    // Two reviewers decide the same review at once: the row guard lets exactly one win, and only it is audited.
    await runtime.repos.actors.insert({ id: "actor-reviewer-2", displayName: "Second Reviewer", role: "reviewer", tokenHash: "it-reviewer-2" });
    const second = await runtime.repos.actors.get("actor-reviewer-2");
    if (!second) throw new Error("second reviewer missing");
    const raced = await runtime.service.search({
      actor: operator,
      purposeCode: "record_reconciliation",
      legalBasis: "consent",
      datasetId: "workforce_records",
      edition: "business",
      image: syntheticFixture("avery-quinn"),
    });
    const outcomes = await Promise.allSettled([
      runtime.service.decide({ actor: reviewer, reviewId: raced.reviewId, decision: "reject", notes: "First reviewer rejects this one." }),
      runtime.service.decide({ actor: second, reviewId: raced.reviewId, decision: "inconclusive", notes: "Second reviewer cannot call it." }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const lost = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    expect((lost?.reason as { code?: string }).code).toBe("REVIEW_ALREADY_DECIDED");
    const racedEntries = (await runtime.service.listAudit()).filter(
      (entry) => entry.action === "review" && entry.attestation.reviewId === raced.reviewId,
    );
    expect(racedEntries).toHaveLength(1);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);

    // The review queue comes from one joined read and carries the same summary fields.
    const decidedQueue = await runtime.service.listReviews("decided");
    expect(decidedQueue.map((review) => review.reviewId)).toEqual([raced.reviewId, search.reviewId]);
    expect(decidedQueue[0]).toMatchObject({
      status: "decided",
      purposeCode: "record_reconciliation",
      datasetId: "workforce_records",
      topCid: "cid://infinitum/fixture-avery-quinn",
      subjectName: "Avery Quinn",
      searchedBy: { id: operator.id, displayName: operator.displayName },
    });
    expect(decidedQueue[0]).toEqual({ ...(await runtime.service.getReview(raced.reviewId)), notes: undefined, selectedCid: undefined, candidates: undefined });
    expect(await runtime.service.listReviews("pending")).toEqual([]);
    // LIMIT and the searcher filter run in SQL.
    expect((await runtime.service.listReviews("decided", { limit: 1 })).map((review) => review.reviewId)).toEqual([raced.reviewId]);
    expect((await runtime.service.listReviews(undefined, { searchedBy: operator.id })).map((review) => review.reviewId)).toEqual([
      raced.reviewId,
      search.reviewId,
    ]);
    expect(await runtime.service.listReviews(undefined, { searchedBy: "actor-nobody" })).toEqual([]);

    // Usage figures read only their window, through the recorded_at index, and match a filter over the whole log.
    const everything = await runtime.service.listAudit();
    const cut = everything[Math.floor(everything.length / 2)].recordedAt;
    expect((await runtime.repos.audit.since(cut)).map((entry) => entry.seq)).toEqual(
      everything.filter((entry) => entry.recordedAt >= cut).map((entry) => entry.seq),
    );
    expect(await runtime.repos.audit.since(new Date(Date.now() + 60_000).toISOString())).toEqual([]);
    const indexes = await pool.query("SELECT indexname FROM pg_indexes WHERE tablename = 'audit_entries'");
    expect(indexes.rows.map((row) => row.indexname)).toContain("audit_entries_recorded_idx");

    // Two API instances withdraw the same person at once: the subject row lock lets one record it, the other sees it.
    const other = await createPgRuntime(env, pool);
    const blake = "cid://infinitum/fixture-blake-two-instances";
    await runtime.service.enroll({
      actor: admin,
      cid: blake,
      displayName: "Blake Two",
      image: syntheticFixture("blake-two"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
    });
    const twoWithdrawals = await Promise.allSettled([runtime.service.withdraw(admin, blake), other.service.withdraw(admin, blake)]);
    expect(twoWithdrawals.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((twoWithdrawals.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "CONSENT_WITHDRAWN" });
    const withdrawals = (await runtime.service.listAudit()).filter((entry) => entry.action === "withdraw" && entry.attestation.subjectCid === blake);
    expect(withdrawals).toHaveLength(1);
    expect((await runtime.service.verifyAudit()).ok).toBe(true);

    // Right to erasure on the real store: the row keeps its CID, loses the name and attributes, and the chain verifies.
    const erasable = "cid://infinitum/fixture-drew-erased";
    await runtime.service.enroll({
      actor: admin,
      cid: erasable,
      displayName: "Drew Erased",
      image: syntheticFixture("drew-erased"),
      legalBasis: "consent",
      purposes: [{ purposeCode: "record_reconciliation", datasetIds: ["workforce_records"] }],
      recordAttributes: { employeeId: "CE-2001" },
    });
    const erased = await runtime.service.eraseSubject(admin, erasable);
    expect(erased.status).toBe("withdrawn");
    expect(erased.template.present).toBe(false);
    const row = await pool.query("SELECT display_name, record_attributes, status FROM subjects WHERE cid = $1", [erasable]);
    expect(row.rows[0].display_name).not.toContain("Drew");
    // The column may hold sealed text at rest, so check what the store reads back, and that the raw value no longer holds the old attribute.
    expect(erased.recordAttributes).toEqual({});
    expect(JSON.stringify(row.rows[0].record_attributes)).not.toContain("CE-2001");
    expect(row.rows[0].status).toBe("withdrawn");
    const live = await pool.query("SELECT count(*)::int AS n FROM template_pointers WHERE cid = $1 AND purged_at IS NULL", [erasable]);
    expect(live.rows[0].n).toBe(0);
    const granted = await pool.query("SELECT count(*)::int AS n FROM consents WHERE cid = $1 AND status = 'granted'", [erasable]);
    expect(granted.rows[0].n).toBe(0);
    const erasures = (await runtime.service.listAudit()).filter((entry) => entry.action === "erase" && entry.attestation.subjectCid === erasable);
    expect(erasures).toHaveLength(1);
    expect(JSON.stringify(erasures[0].attestation)).not.toContain("Drew");
    expect((await runtime.service.verifyAudit()).ok).toBe(true);
  });
});
