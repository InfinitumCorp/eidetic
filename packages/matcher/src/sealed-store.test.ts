// © Infinitum Corporation®. All rights reserved.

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
  templateKeyId,
} from "./index.js";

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

  it("reads templates sealed under a previous key and re-seals them under the current one", async () => {
    const inner = new MemoryBiometricStore();
    const oldKey = randomBytes(32);
    await new SealedBiometricStore(inner, { key: oldKey }).put("templates/rotated", plain);
    const rotated = new SealedBiometricStore(inner, { key: randomBytes(32), previousKeys: [oldKey] });
    expect(await rotated.describe("templates/rotated")).toEqual({ sealed: true, keyId: templateKeyId(oldKey), current: false });
    expect(Buffer.from(await rotated.get("templates/rotated")).equals(plain)).toBe(true);
    expect(await rotated.reseal("templates/rotated")).toBe(true);
    expect(await rotated.reseal("templates/rotated")).toBe(false);
    // Once re-sealed, the old key can be dropped.
    const current = (rotated as unknown as { current: { key: Buffer } }).current.key;
    expect(Buffer.from(await new SealedBiometricStore(inner, { key: current }).get("templates/rotated")).equals(plain)).toBe(true);
  });

  it("parses keys as 32 bytes of base64 and refuses anything else", () => {
    const key = randomBytes(32);
    expect(parseTemplateKey(` ${key.toString("base64")}\n`).equals(key)).toBe(true);
    for (const bad of ["", "short", randomBytes(16).toString("base64"), key.toString("hex"), `${key.toString("base64")}!`]) {
      expect(() => parseTemplateKey(bad)).toThrow(/32 random bytes/);
    }
    expect(() => new SealedBiometricStore(new MemoryBiometricStore(), { key: randomBytes(16) })).toThrow(/32 bytes/);
  });

  it("matches through a sealed filesystem store, owner-only on disk, and leaves out a swapped template", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "eidetic-sealed-"));
    const store = new SealedBiometricStore(new FilesystemBiometricStore(root), { key: randomBytes(32) });
    const matcher = new MockMatcher(store);
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    const jordan = await matcher.enroll(syntheticFixture("jordan-blake"));
    const file = path.join(root, avery.templateRef);
    expect(readFileSync(file).subarray(0, 5).toString("ascii")).toBe("EIDS1");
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
    expect(Buffer.from(await store.get("templates/abc")).toString()).toBe("first");
    expect(readdirSync(path.join(root, "templates")).sort()).toEqual(["abc", "def"]);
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
