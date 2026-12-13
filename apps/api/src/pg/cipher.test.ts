// © Infinitum Corporation®. All rights reserved.

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RecordFieldCipher, infoFor } from "./cipher.js";

const key = (): Uint8Array => new Uint8Array(randomBytes(64));

describe("RecordFieldCipher", () => {
  it("seals to base64 INF5 and opens back to the same text", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    const sealed = cipher.seal("subjects.record_attributes", "cid-1", '{"name":"Ada"}');
    expect(sealed).not.toContain("Ada");
    expect(Buffer.from(sealed, "base64").subarray(0, 4).toString("latin1")).toBe("INF5");
    expect(cipher.open("subjects.record_attributes", "cid-1", sealed)).toBe('{"name":"Ada"}');
  });

  it("round-trips empty and non-ASCII values", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    for (const value of ["", "Zoë · Ψ · 名前 · 🙂"]) {
      expect(cipher.open("reviews.notes", "r1", cipher.seal("reviews.notes", "r1", value))).toBe(value);
    }
  });

  it("uses fresh salt and nonce per write, so equal values do not seal equal", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    expect(cipher.seal("reviews.notes", "r1", "same")).not.toBe(cipher.seal("reviews.notes", "r1", "same"));
  });

  it("is deterministic only when salt and nonce are pinned", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    const opts = { salt: new Uint8Array(32).fill(7), nonce: new Uint8Array(12).fill(9) };
    expect(cipher.seal("reviews.notes", "r1", "x", opts)).toBe(cipher.seal("reviews.notes", "r1", "x", opts));
  });

  it("passes plaintext written before sealing through unchanged", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    for (const stored of ["", "   ", "reviewer note: looks fine", '{"a":1}', "QUJD", "aGVsbG8gd29ybGQgdGhpcyBpcyBhIGxvbmcgZW5vdWdoIGJhc2U2NCBzdHJpbmcgdG8gcGFzcyB0aGUgbWluaW11bSBsZW5ndGggY2hlY2s="]) {
      expect(cipher.open("reviews.notes", "r1", stored)).toBe(stored);
    }
  });

  it("refuses a sealed value moved to another row or column", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    const sealed = cipher.seal("subjects.record_attributes", "cid-1", "private");
    expect(() => cipher.open("subjects.record_attributes", "cid-2", sealed)).toThrow(/inf512: cannot open/);
    expect(() => cipher.open("reviews.notes", "cid-1", sealed)).toThrow(/inf512: cannot open/);
  });

  it("fails closed under the wrong master instead of returning ciphertext or plaintext", () => {
    const sealed = new RecordFieldCipher({ current: key(), previous: [] }).seal("reviews.notes", "r1", "secret");
    const other = new RecordFieldCipher({ current: key(), previous: [] });
    expect(() => other.open("reviews.notes", "r1", sealed)).toThrow(/inf512: cannot open reviews\.notes/);
  });

  it("fails closed on a tampered ciphertext byte", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    const bytes = Buffer.from(cipher.seal("reviews.notes", "r1", "secret value"), "base64");
    bytes[bytes.length - 20] ^= 0x01;
    expect(() => cipher.open("reviews.notes", "r1", bytes.toString("base64"))).toThrow(/inf512: cannot open/);
  });

  it("opens values sealed under a previous master during rotation, and seals new ones under the current", () => {
    const oldKey = key();
    const sealedOld = new RecordFieldCipher({ current: oldKey, previous: [] }).seal("reviews.notes", "r1", "before rotation");
    const rotated = new RecordFieldCipher({ current: key(), previous: [oldKey] });
    expect(rotated.open("reviews.notes", "r1", sealedOld)).toBe("before rotation");
    const resealed = rotated.seal("reviews.notes", "r1", "before rotation");
    expect(() => new RecordFieldCipher({ current: oldKey, previous: [] }).open("reviews.notes", "r1", resealed)).toThrow(/inf512: cannot open/);
  });

  it("derives keyId from the first 8 bytes of the current master", () => {
    const current = key();
    expect(new RecordFieldCipher({ current, previous: [] }).keyId).toBe(Buffer.from(current.subarray(0, 8)).toString("hex"));
  });

  it("refuses masters that are not 64 bytes, current or previous", () => {
    expect(() => new RecordFieldCipher({ current: new Uint8Array(32), previous: [] })).toThrow(/64 bytes/);
    expect(() => new RecordFieldCipher({ current: key(), previous: [new Uint8Array(63)] })).toThrow(/64 bytes/);
  });

  it("refuses column or row ids containing the info separator", () => {
    const cipher = new RecordFieldCipher({ current: key(), previous: [] });
    expect(() => cipher.seal("reviews|notes", "r1", "x")).toThrow(/'\|'/);
    expect(() => cipher.seal("reviews.notes", "r1|r2", "x")).toThrow(/'\|'/);
  });
});

describe("infoFor", () => {
  it("binds product, column and row", () => {
    expect(infoFor("reviews.notes", "r1")).toBe("inf512-v1|eidetic|reviews.notes|r1");
  });
});
