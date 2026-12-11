// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import type { AuditAttestation } from "@eidetic/contracts";
import { AuditLog, exportAuditLog, verifyChain, verifyExportDocument, type AuditEntry, type AuditRepository, type MerkleCheckpoint } from "./index.js";

class MemoryAuditRepository implements AuditRepository {
  entries: AuditEntry[] = [];
  points: MerkleCheckpoint[] = [];

  append(build: Parameters<AuditRepository["append"]>[0]) {
    const last = this.entries.at(-1) ?? null;
    return build({ last, nextSeq: (last?.seq ?? 0) + 1, hashes: this.entries.map((entry) => entry.hash) }).then((built) => {
      this.entries.push(built.entry);
      this.points.push(built.checkpoint);
      return built;
    });
  }

  list(): Promise<AuditEntry[]> {
    return Promise.resolve(structuredClone(this.entries));
  }

  checkpoints(): Promise<MerkleCheckpoint[]> {
    return Promise.resolve(structuredClone(this.points));
  }

  sealBlank(throughSeq: number, signature: string): Promise<void> {
    const checkpoint = this.points.find((item) => item.throughSeq === throughSeq);
    if (checkpoint && !checkpoint.signature.startsWith("ed25519:")) checkpoint.signature = signature;
    return Promise.resolve();
  }
}

const attestation = (message: string): AuditAttestation => ({
  outcome: "recorded",
  matchRan: false,
  message,
  subjectCid: "cid://infinitum/fixture-avery-quinn",
});

describe("hash-chained audit log", () => {
  it("links entries and detects tampering", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    await log.record({ actorId: "actor-operator", action: "search", recordedAt: "2026-11-07T12:01:00.000Z", attestation: { ...attestation("searched"), outcome: "allowed", matchRan: true, candidateCount: 1, topConfidence: 0.97 } });
    const proof = await log.verify();
    expect(proof.ok).toBe(true);
    expect(proof.entries).toBe(2);
    expect(proof.merkleRoot).toMatch(/^[a-f0-9]{64}$/);
    const tampered = await repository.list();
    tampered[0].attestation.message = "rewritten";
    expect(verifyChain(tampered, await repository.checkpoints(), "missing-public-key").ok).toBe(false);
  });

  it("reads a time window oldest first, whether or not the store can do it in place", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    for (const minute of [0, 1, 2]) {
      await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: `2026-11-07T12:0${minute}:00.000Z`, attestation: attestation(`e${minute}`) });
    }
    expect((await log.since("2026-11-07T12:01:00.000Z")).map((entry) => entry.seq)).toEqual([2, 3]);
    expect(await log.since("2026-11-07T13:00:00.000Z")).toEqual([]);
    const windowed = Object.assign(repository, { since: async (at: string) => (await repository.list()).filter((entry) => entry.recordedAt >= at && entry.seq !== 3) });
    expect((await new AuditLog(windowed).since("2026-11-07T12:01:00.000Z")).map((entry) => entry.seq)).toEqual([2]);
  });

  it("fails a rewritten log whose checkpoints were all removed", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    await log.record({ actorId: "actor-admin", action: "withdraw", recordedAt: "2026-11-07T12:01:00.000Z", attestation: attestation("withdrawn") });
    const entries = await repository.list();
    const proof = verifyChain(entries, [], "missing-public-key");
    expect(proof.ok).toBe(false);
    expect(proof.errors).toContain("no signed checkpoint covers the log head");
    // An empty log is still a valid (empty) log: a new deployment verifies before anything is recorded.
    expect(verifyChain([], [], "missing-public-key").ok).toBe(true);
  });

  it("fails a log with its newest entries cut off, a middle entry deleted, or entries reordered", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    for (const minute of [0, 1, 2, 3]) {
      await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: `2026-11-07T12:0${minute}:00.000Z`, attestation: attestation(`e${minute}`) });
    }
    const entries = await repository.list();
    const points = await repository.checkpoints();
    const key = "missing-public-key";
    expect(verifyChain(entries.slice(0, 3), points, key).errors).toContain("tip checkpoint does not cover the log head");
    expect(verifyChain([entries[0], entries[2], entries[3]], points, key).ok).toBe(false);
    expect(verifyChain([entries[0], entries[2], entries[1], entries[3]], points, key).ok).toBe(false);
  });

  it("refuses to append a biometric payload", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await expect(
      log.record({
        actorId: "actor-admin",
        action: "search",
        recordedAt: "2026-11-07T12:00:00.000Z",
        attestation: { ...attestation("bad"), templateRef: "templates/secret" } as AuditAttestation,
      }),
    ).rejects.toThrow(/DoNotLog/);
    expect(repository.entries).toHaveLength(0);
  });

  it("only proves who signed an export when the verifier key is pinned", async () => {
    const real = new AuditLog(new MemoryAuditRepository());
    await real.record({ actorId: "actor-admin", action: "withdraw", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("withdrawn") });
    const deploymentKey = (await real.export()).publicKeyPem;
    // A rewritten history, signed with someone else's key and carrying that key: self-consistent.
    const forger = new AuditLog(new MemoryAuditRepository());
    await forger.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("rewritten") });
    const forged = await forger.export();
    expect(verifyExportDocument(forged).ok).toBe(true);
    const pinned = verifyExportDocument(forged, { publicKeyPem: deploymentKey });
    expect(pinned.ok).toBe(false);
    expect(pinned.errors).toContain("checkpoint 1 signature mismatch");
    // Stripping the embedded key does not help a forger either: the pinned key is what checks the signatures.
    expect(verifyExportDocument({ ...forged, publicKeyPem: deploymentKey }, { publicKeyPem: deploymentKey }).ok).toBe(false);
    expect(verifyExportDocument(await real.export(), { publicKeyPem: deploymentKey }).ok).toBe(true);
  });

  it("refuses a blank or non-Ed25519 pinned key, and matches the pinned key as a key, not as text", async () => {
    const real = new AuditLog(new MemoryAuditRepository());
    await real.record({ actorId: "actor-admin", action: "withdraw", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("withdrawn") });
    const exported = await real.export();
    // An empty key file must not fall back to the export's own key while the caller thinks the signer is pinned.
    for (const blank of ["", "\n", "   \r\n"]) {
      expect(verifyExportDocument(exported, { publicKeyPem: blank })).toMatchObject({ ok: false, errors: ["the pinned verifier key is empty"] });
    }
    expect(verifyExportDocument(exported, { publicKeyPem: "not a key" })).toMatchObject({
      ok: false,
      errors: ["the pinned verifier key is not an Ed25519 public key"],
    });
    // The right key saved with Windows line endings is still the right key.
    const crlf = exported.publicKeyPem.replace(/\n/g, "\r\n");
    expect(verifyExportDocument(exported, { publicKeyPem: crlf })).toMatchObject({ ok: true, errors: [] });
    expect(verifyExportDocument({ ...exported, publicKeyPem: crlf }, { publicKeyPem: exported.publicKeyPem }).ok).toBe(true);
  });

  it("signs checkpoints and refuses biometric keys in an export", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    const exported = await log.export();
    expect(exported.checkpoints[0].signature.startsWith("ed25519:")).toBe(true);
    expect(exported.algorithm).toBe("ed25519");
    expect(verifyExportDocument(exported).ok).toBe(true);
    const tampered = structuredClone(exported);
    tampered.checkpoints[0].signature = `ed25519:${"A".repeat(40)}`;
    expect(verifyExportDocument(tampered).ok).toBe(false);
    const swapped = structuredClone(exported);
    swapped.publicKeyPem = "not-the-pinned-key";
    expect(verifyExportDocument(swapped, { publicKeyPem: exported.publicKeyPem }).errors.join(" ")).toMatch(/pinned/);
    expect(() => exportAuditLog([{ ...repository.entries[0], attestation: { ...attestation("x"), embedding: [1] } as AuditEntry["attestation"] }], [], "not-a-key")).toThrow(/DoNotLog|refused/);
  });

  it("fails a damaged or edited export with a reason instead of crashing the verifier", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    const exported = await log.export();
    const damaged: Array<[string, unknown, RegExp]> = [
      ["a list", [], /malformed/],
      ["a key that is not text", { ...exported, publicKeyPem: 5 }, /publicKeyPem/],
      ["entries that are not a list", { ...exported, entries: "abc" }, /entries/],
      ["checkpoints that are not a list", { ...exported, checkpoints: {} }, /checkpoints/],
      ["a null entry", { ...exported, entries: [null] }, /entry 1/],
      ["an entry without an attestation", { ...exported, entries: [{ ...exported.entries[0], attestation: null }] }, /attestation/],
      ["a checkpoint signature that is not text", { ...exported, checkpoints: [{ ...exported.checkpoints[0], signature: 5 }] }, /signature/],
      ["a biometric field", { ...exported, entries: [{ ...exported.entries[0], embedding: [1] }] }, /refused/],
      // Stripped of its lists, an export would otherwise verify as an empty, intact log.
      ["no entries or checkpoints", { publicKeyPem: exported.publicKeyPem }, /no entries list/],
      ["no checkpoints", { ...exported, checkpoints: undefined }, /no checkpoints list/],
    ];
    for (const [, document, reason] of damaged) {
      const result = verifyExportDocument(document);
      expect(result.ok).toBe(false);
      expect(result.errors.join(" ")).toMatch(reason);
    }
    expect(verifyExportDocument(exported).ok).toBe(true);
  });

  it("verifies and exports a consistent snapshot when an append lands between its two reads", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    // Another request appends right after the entries are read and before the checkpoints are.
    const checkpoints = repository.checkpoints.bind(repository);
    let raced = 0;
    repository.checkpoints = async () => {
      raced += 1;
      await log.record({ actorId: "actor-admin", action: "purpose_upsert", recordedAt: `2026-11-07T12:0${raced}:30.000Z`, attestation: attestation("raced") });
      return checkpoints();
    };
    const proof = await log.verify();
    expect(proof.ok).toBe(true);
    expect(proof.entries).toBe(1);
    const document = await log.export();
    expect(document.checkpoints.map((checkpoint) => checkpoint.throughSeq)).toEqual([1, 2]);
    expect(document.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(verifyExportDocument(document).ok).toBe(true);
  });

  it("fails verify and export when the newest entries were removed but their checkpoints remain", async () => {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    for (const minute of [0, 1, 2]) {
      await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: `2026-11-07T12:0${minute}:00.000Z`, attestation: attestation(`entry ${minute}`) });
    }
    expect((await log.verify()).ok).toBe(true);
    // Tail truncated (the triggers that refuse DELETE turned off): the log still chains and its old checkpoints still sign.
    repository.entries.pop();
    const proof = await log.verify();
    expect(proof.ok).toBe(false);
    expect(proof.errors.join(" ")).toMatch(/checkpoint 3 leaf count mismatch|tip checkpoint does not cover the log head/);
    const document = await log.export();
    expect(document.checkpoints.map((checkpoint) => checkpoint.throughSeq)).toEqual([1, 2, 3]);
    expect(verifyExportDocument(document).ok).toBe(false);

    repository.entries.length = 0;
    expect((await log.verify()).ok).toBe(false);
  });
});

describe("one checkpoint per entry", () => {
  async function threeEntries() {
    const log = new AuditLog(new MemoryAuditRepository());
    for (const minute of ["00", "01", "02"]) {
      await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: `2026-11-07T12:${minute}:00.000Z`, attestation: attestation(`entry ${minute}`) });
    }
    return log.export();
  }

  it("reports a middle checkpoint that was deleted, though every remaining one checks out", async () => {
    const exported = await threeEntries();
    expect(verifyExportDocument(exported).ok).toBe(true);
    const missing = { ...exported, checkpoints: exported.checkpoints.filter((checkpoint) => checkpoint.throughSeq !== 2) };
    const result = verifyExportDocument(missing);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(["seq 2 has no checkpoint"]);
  });

  it("reports a checkpoint written twice", async () => {
    const exported = await threeEntries();
    const doubled = { ...exported, checkpoints: [...exported.checkpoints, exported.checkpoints[0]] };
    const result = verifyExportDocument(doubled);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("checkpoint 1 appears 2 times");
  });
});

describe("signing legacy checkpoints", () => {
  async function legacyLog() {
    const repository = new MemoryAuditRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation("enrolled") });
    await log.record({ actorId: "actor-admin", action: "enroll", recordedAt: "2026-11-07T12:01:00.000Z", attestation: attestation("again") });
    // As an old HMAC deployment left them: no Ed25519 signature.
    for (const point of repository.points) point.signature = "hmac:legacy";
    return { repository, log };
  }

  it("signs legacy checkpoints over an intact log, after which it verifies", async () => {
    const { log } = await legacyLog();
    expect((await log.verify()).ok).toBe(false);
    expect(await log.signLegacy()).toBe(2);
    expect((await log.verify()).ok).toBe(true);
    expect(await log.signLegacy()).toBe(0);
  });

  it("signs nothing when an entry or a legacy checkpoint's root does not match the log", async () => {
    const edited = await legacyLog();
    edited.repository.entries[0]!.attestation.message = "rewritten";
    await expect(edited.log.signLegacy()).rejects.toThrow(/does not verify, so no legacy checkpoint was signed/);
    expect(edited.repository.points.every((point) => point.signature === "hmac:legacy")).toBe(true);

    const forged = await legacyLog();
    forged.repository.points[0]!.merkleRoot = "0".repeat(64);
    await expect(forged.log.signLegacy()).rejects.toThrow(/merkle root mismatch/);
    expect(forged.repository.points.every((point) => point.signature === "hmac:legacy")).toBe(true);
  });
});
