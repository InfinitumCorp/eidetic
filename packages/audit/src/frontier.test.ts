// © Infinitum Corporation®. All rights reserved.
// A stored Merkle frontier lets the next checkpoint be computed without reading the whole log, and gives exactly the
// roots a full read gives. A damaged frontier is never trusted.

import { describe, expect, it } from "vitest";
import { sha256Hex, type AuditAttestation } from "@eidetic/contracts";
import {
  AuditLog,
  MerkleAccumulator,
  merkleRoot,
  verifyChain,
  type AuditEntry,
  type AuditRepository,
  type MerkleCheckpoint,
  type MerkleFrontier,
} from "./index.js";
import { createEphemeralEd25519Signer } from "./signer.js";

/** A store that hands the log only the head and the last frontier, never the earlier hashes. */
class FrontierOnlyRepository implements AuditRepository {
  entries: AuditEntry[] = [];
  points: MerkleCheckpoint[] = [];
  frontier: MerkleFrontier | null = null;

  async append(build: Parameters<AuditRepository["append"]>[0]) {
    const last = this.entries.at(-1) ?? null;
    const built = await build({ last, nextSeq: (last?.seq ?? 0) + 1, frontier: this.frontier, ...(last ? {} : { hashes: [] }) });
    this.entries.push(built.entry);
    this.points.push(built.checkpoint);
    this.frontier = built.frontier;
    return built;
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
const leaves = (n: number) => Array.from({ length: n }, (_, index) => sha256Hex(`leaf-${index}`));

describe("Merkle frontier", () => {
  it("restores to the same root as the full tree, for every size up to 70", () => {
    const all = leaves(70);
    const accumulator = new MerkleAccumulator();
    for (let size = 0; size <= all.length; size += 1) {
      const restored = MerkleAccumulator.fromFrontier(JSON.parse(JSON.stringify(accumulator.frontier())));
      expect(restored?.size).toBe(size);
      expect(restored?.root()).toBe(merkleRoot(all.slice(0, size)));
      if (size < all.length) {
        restored!.push(all[size]);
        accumulator.push(all[size]);
        expect(restored!.root()).toBe(accumulator.root());
      }
    }
  });

  it("refuses a frontier whose nodes do not match its size, or that is not made of SHA-256 digests", () => {
    const accumulator = new MerkleAccumulator();
    for (const leaf of leaves(5)) accumulator.push(leaf);
    const good = accumulator.frontier();
    expect(MerkleAccumulator.fromFrontier(good)?.root()).toBe(accumulator.root());
    expect(MerkleAccumulator.fromFrontier({ ...good, size: 6 })).toBeNull();
    expect(MerkleAccumulator.fromFrontier({ ...good, size: 4 })).toBeNull();
    expect(MerkleAccumulator.fromFrontier({ size: 5, nodes: [good.nodes[0], null, "not-a-digest"] })).toBeNull();
    expect(MerkleAccumulator.fromFrontier({ size: -1, nodes: [] })).toBeNull();
    expect(MerkleAccumulator.fromFrontier("{}")).toBeNull();
    expect(MerkleAccumulator.fromFrontier(null)).toBeNull();
  });
});

describe("audit log appends from a stored frontier", () => {
  it("signs the same checkpoints as a full read and verifies", async () => {
    const signer = createEphemeralEd25519Signer();
    const repository = new FrontierOnlyRepository();
    const log = new AuditLog(repository, signer);
    for (let n = 1; n <= 37; n += 1) {
      await log.record({ actorId: "actor-admin", action: "purpose_upsert", recordedAt: new Date(Date.UTC(2026, 10, 7, 12, 0, n)).toISOString(), attestation: attestation(n) });
    }
    for (const checkpoint of repository.points) {
      const covered = repository.entries.slice(0, checkpoint.leafCount).map((entry) => entry.hash);
      expect(checkpoint.merkleRoot).toBe(merkleRoot(covered));
    }
    const result = verifyChain(repository.entries, repository.points, await signer.publicKeyPem());
    expect(result).toMatchObject({ ok: true, entries: 37 });
  });

  it("refuses to guess when neither a frontier nor the earlier hashes cover the log", async () => {
    const repository = new FrontierOnlyRepository();
    const log = new AuditLog(repository);
    await log.record({ actorId: "a", action: "purpose_upsert", recordedAt: "2026-11-07T12:00:00.000Z", attestation: attestation(1) });
    repository.frontier = null;
    await expect(
      log.record({ actorId: "a", action: "purpose_upsert", recordedAt: "2026-11-07T12:00:01.000Z", attestation: attestation(2) }),
    ).rejects.toThrow(/earlier entry hashes/);
    expect(repository.entries).toHaveLength(1);
  });
});
