// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import {
  LocalPatternRedactor,
  PresidioRedactor,
  canonicalJson,
  clipMessage,
  isWellFormedJson,
  classifyLogField,
  consentIsLive,
  sealAttestation,
  sha256Hex,
} from "./index.js";

describe("attestation sealing", () => {
  it("classifies biometric field names as DoNotLog", () => {
    expect(classifyLogField("embedding")).toBe("do_not_log");
    expect(classifyLogField("templateRef")).toBe("do_not_log");
    expect(classifyLogField("notes")).toBe("unsafe");
    expect(classifyLogField("purposeCode")).toBe("safe");
  });

  it("refuses embeddings and keeps a stable canonical hash", () => {
    const attestation = sealAttestation({
      message: "Consent recorded.",
      matchRan: false,
      outcome: "recorded",
      subjectCid: "cid://infinitum/example",
    });
    expect(canonicalJson(attestation)).toBe(canonicalJson({ ...attestation }));
    expect(sha256Hex(canonicalJson(attestation))).toMatch(/^[a-f0-9]{64}$/);
    // A "__proto__" key is data: it stays in the canonical text, so content added under it changes the hash.
    const tampered = JSON.parse('{"a":1,"nested":{"__proto__":{"added":true},"b":2}}');
    expect(canonicalJson(tampered)).toBe('{"a":1,"nested":{"__proto__":{"added":true},"b":2}}');
    expect(canonicalJson(tampered)).not.toBe(canonicalJson({ a: 1, nested: { b: 2 } }));
    expect(canonicalJson(JSON.parse('{"__proto__":{"x":1}}'))).toBe('{"__proto__":{"x":1}}');
    expect(() =>
      sealAttestation({
        outcome: "recorded",
        matchRan: false,
        message: "no",
        embedding: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
      }),
    ).toThrow(/DoNotLog/);
  });

  it("redacts contact strings locally and does not call Presidio unless a client is bound", () => {
    const redactor = new LocalPatternRedactor();
    expect(redactor.redact("Reach ada@example.com or 202-555-0100.")).toBe(
      "Reach [redacted-email] or [redacted-phone].",
    );
    expect(() => new PresidioRedactor().redact("hello")).toThrow(/Presidio is not configured/);
    expect(new PresidioRedactor((text) => text.replace("secret", "[x]")).redact("secret")).toBe("[x]");
  });
});

describe("redaction, expiry and encoded payloads", () => {
  it("redacts bracketed, international and unseparated phone numbers and ids, and leaves ordinary notes alone", () => {
    const redactor = new LocalPatternRedactor();
    expect(redactor.redact("call (202) 555-0147 or +7 916 123-45-67, ssn 123 45 6789 / 123456789")).toBe(
      "call [redacted-phone] or [redacted-phone], ssn [redacted-id] / [redacted-id]",
    );
    expect(redactor.redact("+44 (20) 7946 0958, 2025550147, 1-800-555-0199")).toBe("[redacted-phone], [redacted-phone], [redacted-phone]");
    const ordinary = "Badge B-999 checked on 2026-12-02 at 14:05, ticket 4711, room 12, score 0.87, version 1.2.3";
    expect(redactor.redact(ordinary)).toBe(ordinary);
    expect(redactor.redact("card 4111 1111 1111 1111, 4111-1111-1111-1111 and 5500005555555559")).toBe(
      "card [redacted-card], [redacted-card] and [redacted-card]",
    );
    expect(redactor.redact("seen from 10.1.2.3 and 2001:db8::7, fe80::1 and 2001:0db8:0000:0000:0000:ff00:0042:8329")).toBe(
      "seen from [redacted-ip] and [redacted-ip], [redacted-ip] and [redacted-ip]",
    );
    // Not cards or addresses: a long number that fails the Luhn check, a clock time, a version.
    // A card typed after another number is still found, and the other number is kept.
    expect(redactor.redact("order 12 4111111111111111 paid")).toBe("order 12 [redacted-card] paid");
    expect(redactor.redact("ref 7-4111-1111-1111-1111-9")).toBe("ref 7-[redacted-card]-9");
    // A hex word before "::" is not an address.
    expect(redactor.redact("Face:: seen, beef::")).toBe("Face:: seen, beef::");
    const notPii = "order 1234567890123456 at 14:05:30, build 1.2.3.4.5 ok, addr 10.1.2.3.";
    expect(redactor.redact(notPii)).toBe("order 1234567890123456 at 14:05:30, build 1.2.3.4.5 ok, addr [redacted-ip].");
  });

  it("compares consent expiry as an instant, and treats an unreadable expiry as lapsed", () => {
    const at = "2026-12-02T08:00:00.000Z";
    expect(consentIsLive({ status: "granted", expiresAt: "2026-12-02T10:00:00+03:00" }, at)).toBe(false);
    expect(consentIsLive({ status: "granted", expiresAt: "2026-12-02T08:00:00Z" }, at)).toBe(false);
    expect(consentIsLive({ status: "granted", expiresAt: "2026-12-02T08:00:00.001Z" }, at)).toBe(true);
    expect(consentIsLive({ status: "granted", expiresAt: "not a date" }, at)).toBe(false);
    expect(consentIsLive({ status: "granted", expiresAt: null }, at)).toBe(true);
    expect(consentIsLive({ status: "withdrawn", expiresAt: null }, at)).toBe(false);
  });

  it("refuses base64url and line-wrapped encodings in an attestation, and keeps long plain notes", () => {
    const base = { outcome: "recorded" as const, matchRan: false, message: "ok" };
    const url = "A_-b".repeat(100);
    expect(() => sealAttestation({ ...base, notes: url })).toThrow(/encoded payload/);
    const wrapped = Array.from({ length: 4 }, () => "QUJD".repeat(15)).join("\n");
    expect(() => sealAttestation({ ...base, notes: wrapped })).toThrow(/encoded payload/);
    const plain = "the badge photo and the workforce record agree on every visible detail the reviewer checked ".repeat(4).trim();
    expect(sealAttestation({ ...base, notes: plain }).notes).toBe(plain);
    const twoHashes = `${"a".repeat(64)} ${"b".repeat(64)}`;
    expect(sealAttestation({ ...base, notes: twoHashes }).notes).toBe(twoHashes);
  });
});

describe("text clipping and well-formed JSON", () => {
  it("never cuts an emoji in half", () => {
    const note = `${"a".repeat(496)}\u{1F600}${"b".repeat(20)}`;
    const clipped = clipMessage(note);
    expect(clipped).toBe(`${"a".repeat(496)}...`);
    expect(isWellFormedJson(clipped)).toBe(true);
    expect(clipMessage(`${"a".repeat(495)}\u{1F600}${"b".repeat(20)}`)).toBe(`${"a".repeat(495)}\u{1F600}...`);
    expect(clipMessage("short")).toBe("short");
  });

  it("finds a lone surrogate anywhere in a parsed body", () => {
    expect(isWellFormedJson({ notes: "ok \u{1F600}", list: ["x", 1, null], nested: { a: true } })).toBe(true);
    expect(isWellFormedJson({ notes: "half \ud83d" })).toBe(false);
    expect(isWellFormedJson({ list: ["\ude00"] })).toBe(false);
    expect(isWellFormedJson({ ["\ud83d"]: "key" })).toBe(false);
  });

  it("finds a NUL character anywhere in a parsed body, which PostgreSQL cannot store in text or jsonb", () => {
    expect(isWellFormedJson(JSON.parse('{"notes":"before\\u0000after"}'))).toBe(false);
    expect(isWellFormedJson({ list: ["\u0000"] })).toBe(false);
    expect(isWellFormedJson({ ["k\u0000"]: "key" })).toBe(false);
    expect(isWellFormedJson({ nested: { deeper: ["ok", { notes: "\u0000" }] } })).toBe(false);
  });
});
