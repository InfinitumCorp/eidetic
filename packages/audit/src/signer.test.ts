// © Infinitum Corporation®. All rights reserved.

import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuditLog, verifyChain, type AuditRepository, type AuditEntry, type MerkleCheckpoint } from "./index.js";
import {
  checkpointSigningBytes,
  createEd25519SignerFromPem,
  createEphemeralEd25519Signer,
  createOpenBaoTransitSigner,
  verifyEd25519Signature,
} from "./signer.js";

class MemoryAuditRepository implements AuditRepository {
  entries: AuditEntry[] = [];
  points: MerkleCheckpoint[] = [];

  async append(build: Parameters<AuditRepository["append"]>[0]) {
    const last = this.entries.at(-1) ?? null;
    const built = await build({ last, nextSeq: (last?.seq ?? 0) + 1, hashes: this.entries.map((entry) => entry.hash) });
    this.entries.push(built.entry);
    this.points.push(built.checkpoint);
    return built;
  }

  list(): Promise<AuditEntry[]> {
    return Promise.resolve(structuredClone(this.entries));
  }

  checkpoints(): Promise<MerkleCheckpoint[]> {
    return Promise.resolve(structuredClone(this.points));
  }

  sealBlank(): Promise<void> {
    return Promise.resolve();
  }
}

describe("Ed25519 checkpoint signers", () => {
  it("verifies a PEM key and an OpenBao transit signature with the public key only", async () => {
    const local = createEphemeralEd25519Signer();
    const pem = await local.publicKeyPem();
    const message = checkpointSigningBytes({ throughSeq: 1, leafCount: 1, merkleRoot: "abc", computedAt: "2026-11-07T00:00:00.000Z" });
    const signature = await local.sign(message);
    const privatePem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const signer = createEd25519SignerFromPem(privatePem);
    const publicPem = await signer.publicKeyPem();
    const openbao = createOpenBaoTransitSigner({
      address: "http://openbao.internal:8200",
      token: "test-token",
      keyName: "eidetic-audit",
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/keys/eidetic-audit")) {
          return new Response(JSON.stringify({ data: { type: "ed25519", latest_version: 1, keys: { "1": { public_key: publicPem } } } }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body)) as { input: string };
        const raw = sign(null, Buffer.from(body.input, "base64"), createPrivateKey(privatePem));
        return new Response(JSON.stringify({ data: { signature: `vault:v1:${Buffer.from(raw).toString("base64")}` } }), { status: 200 });
      },
    });
    const log = new AuditLog(new MemoryAuditRepository(), openbao);
    await log.record({
      actorId: "actor-auditor",
      action: "search",
      recordedAt: "2026-11-07T00:00:00.000Z",
      attestation: { outcome: "recorded", matchRan: false, message: "signed by transit" },
    });
    expect((await log.verify()).ok).toBe(true);
    const exported = await log.export();
    expect(exported.publicKeyPem).toBe(publicPem);
    expect(exported.checkpoints[0].signature.startsWith("ed25519:")).toBe(true);
    expect(signature.startsWith("ed25519:")).toBe(true);
    expect(pem.includes("BEGIN PUBLIC KEY")).toBe(true);
  });
});

describe("OpenBao transit key versions", () => {
  // A fake transit engine holding several Ed25519 key versions, signing with the requested (or latest) one.
  function transit(versions: number) {
    const keys = Array.from({ length: versions }, () => generateKeyPairSync("ed25519"));
    const state = { latest: versions, requested: [] as (number | null)[], ignoreVersion: false };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      // The token header must never follow a redirect to another host.
      expect(init?.redirect).toBe("error");
      if (String(url).endsWith("/keys/eidetic-audit")) {
        const published = Object.fromEntries(
          keys.slice(0, state.latest).map((pair, index) => [String(index + 1), { public_key: pair.publicKey.export({ type: "spki", format: "pem" }).toString() }]),
        );
        return new Response(JSON.stringify({ data: { type: "ed25519", latest_version: state.latest, keys: published } }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { input: string; key_version?: number | null };
      state.requested.push(body.key_version ?? null);
      const version = state.ignoreVersion ? state.latest : (body.key_version ?? state.latest);
      const raw = sign(null, Buffer.from(body.input, "base64"), keys[version - 1].privateKey);
      return new Response(JSON.stringify({ data: { signature: `vault:v${version}:${Buffer.from(raw).toString("base64")}` } }), { status: 200 });
    };
    return { state, fetchImpl };
  }
  const entry = (n: number) => ({
    actorId: "actor-admin",
    action: "purpose_upsert" as const,
    recordedAt: `2026-11-07T00:0${n}:00.000Z`,
    attestation: { outcome: "recorded" as const, matchRan: false, message: `entry ${n}` },
  });

  it("keeps signing with the version it verifies with when the key is rotated under a running process", async () => {
    const engine = transit(2);
    engine.state.latest = 1;
    const log = new AuditLog(
      new MemoryAuditRepository(),
      createOpenBaoTransitSigner({ address: "http://openbao.internal:8200", token: "t", keyName: "eidetic-audit", fetchImpl: engine.fetchImpl }),
    );
    await log.record(entry(1));
    engine.state.latest = 2; // transit/keys/eidetic-audit/rotate
    await log.record(entry(2));
    expect(engine.state.requested).toEqual([1, 1]);
    expect((await log.verify()).ok).toBe(true);
  });

  it("signs and verifies with a pinned older version after a restart", async () => {
    const engine = transit(2);
    const repository = new MemoryAuditRepository();
    const pinned = createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName: "eidetic-audit", keyVersion: 1, fetchImpl: engine.fetchImpl });
    const log = new AuditLog(repository, pinned);
    await log.record(entry(1));
    expect(engine.state.requested).toEqual([1]);
    expect((await log.verify()).ok).toBe(true);
  });

  it("refuses a signature made with another version than the one it asked for", async () => {
    const engine = transit(2);
    engine.state.ignoreVersion = true;
    const signer = createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName: "eidetic-audit", keyVersion: 1, fetchImpl: engine.fetchImpl });
    await expect(signer.sign(new Uint8Array([1]))).rejects.toThrow(/signed with key v2, not v1/);
  });
});

describe("OpenBao timeouts", () => {
  it("fails the sign instead of holding the audit lock when OpenBao hangs", async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const signer = createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName: "eidetic-audit", fetchImpl: hang, timeoutMs: 20 });
    await expect(signer.sign(new Uint8Array([1]))).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

describe("OpenBao transit public key formats", () => {
  // Vault and OpenBao publish an Ed25519 transit key as the base64 of its 32 raw bytes, not as PEM.
  function engine(publicKeyField: (pair: ReturnType<typeof generateKeyPairSync>) => string, tamper = false) {
    const pair = generateKeyPairSync("ed25519");
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/keys/eidetic-audit")) {
        return new Response(JSON.stringify({ data: { type: "ed25519", latest_version: 1, keys: { "1": { public_key: publicKeyField(pair) } } } }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { input: string };
      const raw = Buffer.from(sign(null, Buffer.from(body.input, "base64"), pair.privateKey));
      if (tamper) raw[0] ^= 0xff;
      return new Response(JSON.stringify({ data: { signature: `vault:v1:${raw.toString("base64")}` } }), { status: 200 });
    };
    return { pair, signer: createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName: "eidetic-audit", fetchImpl }) };
  }
  const rawBase64 = (pair: ReturnType<typeof generateKeyPairSync>) =>
    (pair.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");

  it("reads the raw base64 public key Vault and OpenBao return, and the log verifies", async () => {
    const { pair, signer } = engine(rawBase64);
    expect(await signer.publicKeyPem()).toBe(pair.publicKey.export({ type: "spki", format: "pem" }).toString());
    const log = new AuditLog(new MemoryAuditRepository(), signer);
    await log.record({
      actorId: "actor-admin",
      action: "purpose_upsert",
      recordedAt: "2026-11-07T00:00:00.000Z",
      attestation: { outcome: "recorded", matchRan: false, message: "raw key" },
    });
    expect((await log.verify()).ok).toBe(true);
  });

  it("refuses a public key that is not Ed25519, and a signature that does not verify", async () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "pem" }).toString();
    await expect(engine(() => ec).signer.publicKeyPem()).rejects.toThrow(/did not include an Ed25519 public key/);
    await expect(engine(() => "bm90IGEga2V5").signer.publicKeyPem()).rejects.toThrow(/did not include an Ed25519 public key/);
    await expect(engine(rawBase64, true).signer.sign(new Uint8Array([1, 2, 3]))).rejects.toThrow(/does not verify/);
  });
});

describe("audit signing key type", () => {
  it("refuses an RSA or EC private key instead of signing checkpoints that never verify", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => createEd25519SignerFromPem(ec)).toThrow(/must be an Ed25519 private key, not ec/);
    const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(createEd25519SignerFromPem(ed).algorithm).toBe("ed25519");
  });
});

describe("audit verification key type", () => {
  it("does not accept an RSA or EC signature under an RSA or EC key as an ed25519 checkpoint", () => {
    const message = checkpointSigningBytes({ computedAt: "2026-12-10T00:00:00.000Z", leafCount: 1, merkleRoot: "a".repeat(64), throughSeq: 1 });
    for (const pair of [generateKeyPairSync("rsa", { modulusLength: 2048 }), generateKeyPairSync("ec", { namedCurve: "P-256" })]) {
      const forged = `ed25519:${sign(null, message, pair.privateKey).toString("base64url")}`;
      const pem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      expect(verifyEd25519Signature(message, forged, pem)).toBe(false);
      const result = verifyChain([], [{ computedAt: "2026-12-10T00:00:00.000Z", leafCount: 0, merkleRoot: "a".repeat(64), throughSeq: 0, signature: forged }], pem);
      expect(result.ok).toBe(false);
      expect(result.errors).toContain("the verifier key is not an Ed25519 public key");
    }
    const ed = generateKeyPairSync("ed25519");
    const signature = `ed25519:${sign(null, message, ed.privateKey).toString("base64url")}`;
    expect(verifyEd25519Signature(message, signature, ed.publicKey.export({ type: "spki", format: "pem" }).toString())).toBe(true);
    expect(verifyEd25519Signature(message, signature, "not a key")).toBe(false);
    expect(verifyEd25519Signature(message, 42 as unknown as string, ed.publicKey)).toBe(false);
  });
});

describe("OpenBao responses and key names", () => {
  const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

  it("refuses a key name that would change the request path before any call is made", () => {
    for (const keyName of ["../sys/seal", "a/b", "k?x=1", "k#x", ".hidden", ""]) {
      expect(() => createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName, fetchImpl: ok({}) })).toThrow(/key name may use only/);
    }
  });

  it("refuses a latest version that is not a positive whole number", async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    for (const latest of ["1", 1.5, 0, -1]) {
      const signer = createOpenBaoTransitSigner({
        address: "http://o:8200",
        token: "t",
        keyName: "eidetic-audit",
        fetchImpl: ok({ data: { type: "ed25519", latest_version: latest, keys: { "1": { public_key: pem }, [String(latest)]: { public_key: pem } } } }),
      });
      await expect(signer.publicKeyPem()).rejects.toThrow(/unexpected transit key version/);
    }
  });

  it("reports a body that is not JSON, or not an object, as an OpenBao error and releases a refused body", async () => {
    const notJson = createOpenBaoTransitSigner({
      address: "http://o:8200",
      token: "t",
      keyName: "eidetic-audit",
      fetchImpl: async () => new Response("<html>proxy error</html>", { status: 200 }),
    });
    await expect(notJson.publicKeyPem()).rejects.toThrow(/key lookup returned a body that is not JSON/);
    const arrayBody = createOpenBaoTransitSigner({ address: "http://o:8200", token: "t", keyName: "eidetic-audit", fetchImpl: ok([1]) });
    await expect(arrayBody.publicKeyPem()).rejects.toThrow(/key lookup returned an unexpected body/);

    let cancelled = false;
    const refused = createOpenBaoTransitSigner({
      address: "http://o:8200",
      token: "t",
      keyName: "eidetic-audit",
      fetchImpl: async () =>
        new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), { status: 403 }),
    });
    await expect(refused.publicKeyPem()).rejects.toThrow(/key lookup failed/);
    expect(cancelled).toBe(true);
  });

  it("refuses a transit signature that is not a string", async () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signer = createOpenBaoTransitSigner({
      address: "http://o:8200",
      token: "t",
      keyName: "eidetic-audit",
      fetchImpl: async (url) =>
        String(url).includes("/keys/")
          ? new Response(JSON.stringify({ data: { type: "ed25519", latest_version: 1, keys: { "1": { public_key: pem } } } }))
          : new Response(JSON.stringify({ data: { signature: ["vault", "v1", "x"] } })),
    });
    await expect(signer.sign(new Uint8Array([1]))).rejects.toThrow(/unexpected transit signature/);
  });
});
