// В© Infinitum CorporationВ®. All rights reserved.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FilesystemBiometricStore,
  MemoryBiometricStore,
  MockMatcher,
  SealedBiometricStore,
  parseTemplateKey,
  syntheticFixture,
  templateInfo,
  templateKeyId,
} from "./index.js";
import { openGcm } from "@eidetic/crypto";

const plain = Buffer.from(JSON.stringify({ v: 1, embedding: [0.25, 0.5, 0.25] }));

describe("sealed template store", () => {
  it("round-trips a template and keeps only ciphertext in the store underneath", async () => {
    const inner = new MemoryBiometricStore();
    const store = new SealedBiometricStore(inner, { key: randomBytes(32) });
    await store.put("templates/a1", plain);
    const raw = Buffer.from(await inner.get("templates/a1"));
    expect(raw.subarray(0, 5).toString("ascii")).toBe("EIDS1");
    expect(raw.includes(Buffer.from("embedding"))).toBe(false);
    expect(Buffer.from(await store.get("templates/a1")).equals(plain)).toBe(true);
    // Every write uses a fresh IV, so the same template never seals to the same bytes.
    await store.put("templates/a2", plain);
    expect(Buffer.from(await inner.get("templates/a2")).equals(raw)).toBe(false);
  });

  it("refuses a sealed file moved onto another person's path, a changed byte, and an unknown key", async () => {
    const inner = new MemoryBiometricStore();
    const store = new SealedBiometricStore(inner, { key: randomBytes(32) });
    await store.put("templates/alice", plain);
    await store.put("templates/bob", Buffer.from("bob"));
    await inner.put("templates/bob", await inner.get("templates/alice"));
    await expect(store.get("templates/bob")).rejects.toThrow(/did not verify/);

    const tampered = Buffer.from(await inner.get("templates/alice"));
    tampered[tampered.length - 1] ^= 0x01;
    await inner.put("templates/alice", tampered);
    await expect(store.get("templates/alice")).rejects.toThrow(/did not verify/);

    const stranger = new SealedBiometricStore(new MemoryBiometricStore(), { key: randomBytes(32) });
    await stranger.put("templates/carol", plain);
    const other = new SealedBiometricStore(new MemoryBiometricStore(), { key: randomBytes(32) });
    await (other as unknown as { inner: MemoryBiometricStore }).inner.put(
      "templates/carol",
      await (stranger as unknown as { inner: MemoryBiometricStore }).inner.get("templates/carol"),
    );
    await expect(other.get("templates/carol")).rejects.toThrow(/does not hold/);
  });

  it("refuses unsealed files unless plaintext is allowed (demo mode only)", async () => {
    const inner = new MemoryBiometricStore();
    await inner.put("templates/old", plain);
    await expect(new SealedBiometricStore(inner, { key: randomBytes(32) }).get("templates/old")).rejects.toThrow(/not sealed/);
    const demo = new SealedBiometricStore(inner, { key: randomBytes(32), allowPlaintext: true });
    expect(Buffer.from(await demo.get("templates/old")).equals(plain)).toBe(true);
    expect(await demo.describe("templates/old")).toEqual({ sealed: false });
    expect(await demo.reseal("templates/old")).toBe(true);
    expect(await demo.describe("templates/old")).toMatchObject({ sealed: true, current: true });
  });

  it("refuses a sealed file cut short, even where plaintext is allowed, instead of reading it as an old unsealed one", async () => {
    const inner = new MemoryBiometricStore();
    const demo = new SealedBiometricStore(inner, { key: randomBytes(32), allowPlaintext: true });
    await demo.put("templates/cut", plain);
    const whole = Buffer.from(await inner.get("templates/cut"));
    for (const length of [5, 20, 40]) {
      await inner.put("templates/cut", whole.subarray(0, length));
      await expect(demo.get("templates/cut")).rejects.toThrow(/truncated/);
      await expect(demo.describe("templates/cut")).rejects.toThrow(/truncated/);
      await expect(demo.reseal("templates/cut")).rejects.toThrow(/truncated/);
    }
    // Header whole but the body cut: the GCM tag catches it.
    await inner.put("templates/cut", whole.subarray(0, whole.length - 1));
    await expect(demo.get("templates/cut")).rejects.toThrow(/did not verify/);
  });

  it("refuses an inf512 file that is cut short or has a damaged header, even where plaintext is allowed", async () => {
    const inner = new MemoryBiometricStore();
    const demo = new SealedBiometricStore(inner, { key: randomBytes(64), allowPlaintext: true });
    await demo.put("templates/cut", plain);
    const whole = Buffer.from(await inner.get("templates/cut"));
    for (const length of [4, 7, 8, 40, 67]) {
      await inner.put("templates/cut", whole.subarray(0, length));
      await expect(demo.get("templates/cut")).rejects.toThrow(/truncated/);
      await expect(demo.describe("templates/cut")).rejects.toThrow(/truncated/);
      await expect(demo.reseal("templates/cut")).rejects.toThrow(/truncated/);
      // The broken file is left as it was, not sealed again as if it were a template.
      expect(Buffer.from(await inner.get("templates/cut")).equals(whole.subarray(0, length))).toBe(true);
    }
    // Version, algorithm, KDF and flag bytes.
    for (const at of [4, 5, 6, 7]) {
      const damaged = Buffer.from(whole);
      damaged[at] ^= 0x02;
      await inner.put("templates/cut", damaged);
      await expect(demo.get("templates/cut")).rejects.toThrow(/did not verify/);
      await expect(demo.reseal("templates/cut")).rejects.toThrow(/did not verify/);
      expect(Buffer.from(await inner.get("templates/cut")).equals(damaged)).toBe(true);
    }
  });

  it("reads templates sealed under a previous key and re-seals them under the current one", async () => {
    const inner = new MemoryBiometricStore();
    const oldKey = randomBytes(32);
    await new SealedBiometricStore(inner, { key: oldKey }).put("templates/rotated", plain);
    const rotated = new SealedBiometricStore(inner, { key: randomBytes(64), previousKeys: [oldKey] });
    expect(await rotated.describe("templates/rotated")).toEqual({
      sealed: true,
      keyId: templateKeyId(oldKey),
      current: false,
      format: "legacy",
    });
    expect(Buffer.from(await rotated.get("templates/rotated")).equals(plain)).toBe(true);
    // Resealing under a 64-byte master upgrades the file to the frozen format as well as re-keying it, so a
    // second reseal has nothing left to do.
    expect(await rotated.reseal("templates/rotated")).toBe(true);
    expect(Buffer.from(await inner.get("templates/rotated")).subarray(0, 4).toString("ascii")).toBe("INF5");
    expect(await rotated.reseal("templates/rotated")).toBe(false);
    // Once re-sealed, the old key can be dropped.
    const current = (rotated as unknown as { current: { key: Buffer } }).current.key;
    expect(Buffer.from(await new SealedBiometricStore(inner, { key: current }).get("templates/rotated")).equals(plain)).toBe(true);
  });

  it("parses keys as 32 or 64 bytes and refuses anything else", () => {
    const key = randomBytes(32);
    expect(parseTemplateKey(` ${key.toString("base64")}\n`).equals(key)).toBe(true);
    // inf512-v1 masters are 64 bytes, base64 or hex.
    const master = randomBytes(64);
    expect(parseTemplateKey(master.toString("base64")).equals(master)).toBe(true);
    expect(parseTemplateKey(master.toString("hex")).equals(master)).toBe(true);
    for (const bad of ["", "short", randomBytes(16).toString("base64"), randomBytes(48).toString("base64"), `${master.toString("base64")}!`]) {
      expect(() => parseTemplateKey(bad)).toThrow(/random bytes/);
    }
    expect(() => new SealedBiometricStore(new MemoryBiometricStore(), { key: randomBytes(16) })).toThrow(/must be 32 or 64 bytes/);
  });

  it("matches through a sealed filesystem store, owner-only on disk, and leaves out a swapped template", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "eidetic-sealed-"));
    const store = new SealedBiometricStore(new FilesystemBiometricStore(root), { key: randomBytes(64) });
    const matcher = new MockMatcher(store);
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    const jordan = await matcher.enroll(syntheticFixture("jordan-blake"));
    const file = path.join(root, avery.templateRef);
    expect(readFileSync(file).subarray(0, 4).toString("ascii")).toBe("INF5");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const gallery = [
      { cid: "cid://infinitum/avery", templateRef: avery.templateRef, recordAttributes: {} },
      { cid: "cid://infinitum/jordan", templateRef: jordan.templateRef, recordAttributes: {} },
    ];
    const report = await matcher.match({ probe: syntheticFixture("avery-quinn"), gallery, topK: 3 });
    expect(report.candidates[0].cid).toBe("cid://infinitum/avery");

    // Someone with write access to the disk copies Avery's sealed file over Jordan's: it no longer opens, so
    // Jordan drops out of the gallery instead of matching as Avery.
    writeFileSync(path.join(root, jordan.templateRef), readFileSync(file));
    const after = await matcher.match({ probe: syntheticFixture("avery-quinn"), gallery, topK: 3 });
    expect(after.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/avery"]);
  });

  it("seals new templates in the frozen inf512-v1 GCM envelope under a 64-byte master", async () => {
    const inner = new MemoryBiometricStore();
    const master = randomBytes(64);
    const store = new SealedBiometricStore(inner, { key: master });
    await store.put("templates/inf5", plain);
    const raw = Buffer.from(await inner.get("templates/inf5"));
    // Frozen header: "INF5" | version=1 | alg=1 (GCM) | kdf=1 | flags=0.
    expect(raw.subarray(0, 8).equals(Buffer.from([0x49, 0x4e, 0x46, 0x35, 1, 1, 1, 0]))).toBe(true);
    expect(raw.includes(Buffer.from("embedding"))).toBe(false);
    expect(await store.describe("templates/inf5")).toEqual({
      sealed: true,
      keyId: templateKeyId(master),
      current: true,
      format: "inf512-v1",
    });
    // Opens back through the library itself with the store key bound into the info string.
    const opened = openGcm(master, templateInfo("templates/inf5"), new Uint8Array(raw));
    expect(Buffer.from(opened).equals(plain)).toBe(true);
    // Re-seal is a no-op: already current and already inf512.
    expect(await store.reseal("templates/inf5")).toBe(false);
  });

  it("migrates legacy EIDS1 files to inf512-v1 on reseal and keeps opening them before that", async () => {
    const inner = new MemoryBiometricStore();
    const legacyKey = randomBytes(32);
    await new SealedBiometricStore(inner, { key: legacyKey }).put("templates/legacy", plain);
    expect(await inner.get("templates/legacy")).toMatchObject({});
    expect(Buffer.from(await inner.get("templates/legacy")).subarray(0, 5).toString("ascii")).toBe("EIDS1");

    // Before any rotation: a 64-byte master still opens the legacy file through previousKeys.
    const master = randomBytes(64);
    const migrating = new SealedBiometricStore(inner, { key: master, previousKeys: [legacyKey] });
    expect(Buffer.from(await migrating.get("templates/legacy")).equals(plain)).toBe(true);
    expect(await migrating.describe("templates/legacy")).toMatchObject({ format: "legacy", current: false });

    // Reseal rewrites it under the frozen inf512 envelope; the old key can then be dropped.
    expect(await migrating.reseal("templates/legacy")).toBe(true);
    expect(Buffer.from(await inner.get("templates/legacy")).subarray(0, 4).toString("ascii")).toBe("INF5");
    expect(Buffer.from(await new SealedBiometricStore(inner, { key: master }).get("templates/legacy")).equals(plain)).toBe(true);
  });

  it("fails closed on a tampered inf512 file and on a wrong master", async () => {
    const goodKey = randomBytes(64);
    const otherKey = randomBytes(64);

    // Seal a valid envelope in a throwaway store and keep its bytes.
    const freshInner = new MemoryBiometricStore();
    await new SealedBiometricStore(freshInner, { key: goodKey }).put("templates/t", plain);
    const valid = Buffer.from(await freshInner.get("templates/t"));

    // Tampering with any byte of the envelope must fail closed. Byte 4 is the version, which is how a file is
    // recognised at all, so it is flipped between 1 and 3 to stay a plausible header and a byte further in
    // (salt, ciphertext, or the final tag byte) is flipped instead.
    for (const at of [12, 40, valid.length - 1]) {
      const flipped = Buffer.from(valid);
      flipped[at] ^= 0x01;
      const inner = new MemoryBiometricStore();
      await inner.put("templates/t", flipped);
      await expect(new SealedBiometricStore(inner, { key: goodKey }).get("templates/t")).rejects.toThrow(/did not verify/);
    }

    // A different master cannot open it either.
    const inner2 = new MemoryBiometricStore();
    await inner2.put("templates/t", valid);
    await expect(new SealedBiometricStore(inner2, { key: otherKey }).get("templates/t")).rejects.toThrow(/did not verify/);
  });
});

describe("inf512 key rotation and key parsing", () => {
  it("opens inf512 templates sealed under a previous 64-byte master and reseals them under the current one", async () => {
    const inner = new MemoryBiometricStore();
    const oldMaster = randomBytes(64);
    const newMaster = randomBytes(64);
    await new SealedBiometricStore(inner, { key: oldMaster }).put("templates/r1", plain);
    const rotated = new SealedBiometricStore(inner, { key: newMaster, previousKeys: [oldMaster] });
    expect(Buffer.from(await rotated.get("templates/r1")).equals(plain)).toBe(true);
    expect(await rotated.describe("templates/r1")).toEqual({
      sealed: true,
      keyId: templateKeyId(oldMaster),
      current: false,
      format: "inf512-v1",
    });
    expect(await rotated.reseal("templates/r1")).toBe(true);
    expect(await rotated.describe("templates/r1")).toMatchObject({ keyId: templateKeyId(newMaster), current: true });
    expect(await rotated.reseal("templates/r1")).toBe(false);
    // Once resealed, the old master alone no longer opens it.
    await expect(new SealedBiometricStore(inner, { key: oldMaster }).get("templates/r1")).rejects.toThrow(/did not verify/);
  });

  it("still refuses an inf512 template when none of the held keys opens it, or when it is on another path", async () => {
    const inner = new MemoryBiometricStore();
    const stranger = randomBytes(64);
    await new SealedBiometricStore(inner, { key: stranger }).put("templates/x", plain);
    const store = new SealedBiometricStore(inner, { key: randomBytes(64), previousKeys: [randomBytes(64), randomBytes(32)] });
    await expect(store.get("templates/x")).rejects.toThrow(/did not verify/);
    const withKey = new SealedBiometricStore(inner, { key: randomBytes(64), previousKeys: [stranger] });
    await inner.put("templates/y", await inner.get("templates/x"));
    await expect(withKey.get("templates/y")).rejects.toThrow(/did not verify/);
  });

  it("accepts a key wrapped across lines the way openssl rand -base64 64 prints it", () => {
    const master = randomBytes(64);
    const b64 = master.toString("base64");
    const wrapped = `${b64.slice(0, 64)}\n${b64.slice(64)}\n`;
    expect(parseTemplateKey(wrapped).equals(master)).toBe(true);
    expect(parseTemplateKey(`${master.toString("hex").slice(0, 64)}\r\n${master.toString("hex").slice(64)}`).equals(master)).toBe(true);
    expect(() => parseTemplateKey(`${b64.slice(0, 40)}\n`)).toThrow(/64 random bytes/);
  });
});

describe("filesystem template writes", () => {
  it("replaces a template through a renamed temporary file and leaves nothing else behind", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "eidetic-atomic-"));
    const store = new FilesystemBiometricStore(root);
    await store.put("templates/abc", Buffer.from("first"));
    await store.put("templates/abc", Buffer.from("second"));
    expect(Buffer.from(await store.get("templates/abc")).toString()).toBe("second");
    expect(readdirSync(path.join(root, "templates"))).toEqual(["abc"]);
  });

  it("removes its temporary file when the final rename fails", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "eidetic-atomic-"));
    const store = new FilesystemBiometricStore(root);
    await store.put("templates/abc", Buffer.from("first"));
    // A non-empty directory where the target file would go makes the rename fail after the temporary file was written.
    mkdirSync(path.join(root, "templates", "def", "inner"), { recursive: true });
    await expect(store.put("templates/def", Buffer.from("x"))).rejects.toThrow();
    // The previous template is untouched and no temporary file is left lying around.
    expect(Buffer.from(await store.get("templates/abc")).toString()).toBe("first");
    expect(readdirSync(path.join(root, "templates")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reports whether a template is stored, through the seal and on disk; a store that cannot tell gives null", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "eidetic-has-"));
    const disk = new FilesystemBiometricStore(root);
    const sealed = new SealedBiometricStore(disk, { key: randomBytes(32) });
    expect(await sealed.has("templates/x1")).toBe(false);
    await sealed.put("templates/x1", plain);
    expect(await sealed.has("templates/x1")).toBe(true);
    expect(await disk.has("templates/x1")).toBe(true);
    await sealed.delete("templates/x1");
    expect(await sealed.has("templates/x1")).toBe(false);
    // A directory where a template file should be is not a template.
    mkdirSync(path.join(root, "templates", "x2"), { recursive: true });
    expect(await disk.has("templates/x2")).toBe(false);
    await expect(disk.has("../escape")).rejects.toThrow(/rejected/);

    const memory = new MemoryBiometricStore();
    await memory.put("templates/m1", plain);
    expect(await memory.has("templates/m1")).toBe(true);
    expect(await memory.has("templates/m2")).toBe(false);

    const blind = { put: async () => {}, get: async () => new Uint8Array(), delete: async () => {} };
    expect(await new SealedBiometricStore(blind, { key: randomBytes(32) }).has("templates/m1")).toBeNull();
    expect(await new MockMatcher(blind).holds("templates/m1")).toBeNull();
  });
});

