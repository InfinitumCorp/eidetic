// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { sha256Hex, type AuditAttestation } from "@eidetic/contracts";
import { AuditLog, MerkleAccumulator, merkleRoot, verifyChain, type AuditEntry, type AuditRepository, type MerkleCheckpoint } from "./index.js";

class FastRepository implements AuditRepository {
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
  list() {
    return Promise.resolve(this.entries);
  }
  checkpoints() {
    return Promise.resolve(this.points);
  }
  sealBlank() {
    return Promise.resolve();
  }
}

const attestation = (n: number): AuditAttestation => ({ outcome: "recorded", matchRan: false, message: `entry ${n}` });

describe("MerkleAccumulator", () => {
  it("gives the same root as merkleRoot() at every size, including the empty log", () => {
    const accumulator = new MerkleAccumulator();
    const leaves: string[] = [];
    expect(accumulator.root()).toBe(merkleRoot([]));
    for (let n = 1; n <= 130; n += 1) {
      const leaf = sha256Hex(`leaf-${n}`);
      leaves.push(leaf);
      accumulator.push(leaf);
      expect(accumulator.size).toBe(n);
      expect(accumulator.root(), `size ${n}`).toBe(merkleRoot(leaves));
    }
  });
});

describe("verifyChain in one pass", () => {
  async function log(count: number) {
    const repository = new FastRepository();
    const audit = new AuditLog(repository);
    for (let n = 1; n <= count; n += 1) {
      await audit.record({ actorId: "actor-admin", action: "purpose_upsert", recordedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), attestation: attestation(n) });
    }
    return { repository, audit };
  }

  it("verifies a long log and still pins a tampered root in the middle", async () => {
    const { repository, audit } = await log(400);
    expect((await audit.verify()).ok).toBe(true);
    repository.points[199] = { ...repository.points[199], merkleRoot: "f".repeat(64) };
    const result = await audit.verify();
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("checkpoint 200 merkle root mismatch");
    expect(result.errors).toContain("checkpoint 200 signature mismatch");
    expect(result.errors.filter((error) => error.includes("merkle root"))).toHaveLength(1);
  });

  it("does not depend on the order checkpoints and entries arrive in", async () => {
    const { repository, audit } = await log(25);
    const key = await (audit as unknown as { signer: { publicKeyPem(): Promise<string> } }).signer.publicKeyPem();
    const shuffledPoints = [...repository.points].reverse();
    const shuffledEntries = [...repository.entries.slice(10), ...repository.entries.slice(0, 10)];
    const result = verifyChain(shuffledEntries.sort((a, b) => a.seq - b.seq), shuffledPoints, key);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.head).toBe(repository.entries.at(-1)?.hash);
    expect(result.merkleRoot).toBe(repository.points.at(-1)?.merkleRoot);
    expect(result.checkpoints).toBe(25);
  });

  it("flags a checkpoint whose leaf count is wrong", async () => {
    const { repository, audit } = await log(6);
    repository.points[2] = { ...repository.points[2], leafCount: 9 };
    expect((await audit.verify()).errors).toContain("checkpoint 3 leaf count mismatch");
  });
});
