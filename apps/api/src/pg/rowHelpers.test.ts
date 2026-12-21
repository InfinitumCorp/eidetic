// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { attestationValue, editionValue, evidenceArray, fairnessReportValue, jsonObject, legalBasisValue, oneOf, roleValue, text, textArray, timestampOrNull } from "./stores.js";

describe("textArray", () => {
  it("returns arrays of strings", () => {
    expect(textArray(["a", "b"])).toEqual(["a", "b"]);
    expect(textArray([])).toEqual([]);
  });

  it("rejects non-arrays and mixed arrays", () => {
    expect(() => textArray("a")).toThrow("Expected text array");
    expect(() => textArray(null)).toThrow("Expected text array");
    expect(() => textArray(["a", 1])).toThrow("Expected text array");
  });
});

describe("jsonObject", () => {
  it("parses JSON text and keeps only string values", () => {
    expect(jsonObject('{"a":"x","b":2}')).toEqual({ a: "x" });
    expect(jsonObject({ a: "x", b: null })).toEqual({ a: "x" });
  });

  it("returns an empty object for null, arrays and scalars", () => {
    expect(jsonObject(null)).toEqual({});
    expect(jsonObject("[1]")).toEqual({});
    expect(jsonObject("5")).toEqual({});
  });

  it("propagates the corrupt JSON error", () => {
    expect(() => jsonObject("{bad")).toThrow("Expected valid JSON");
  });
});

describe("text", () => {
  it("returns string columns and names the key when invalid", () => {
    expect(text({ name: "x" }, "name")).toBe("x");
    expect(() => text({ name: 1 }, "name")).toThrow("Expected text in name");
    expect(() => text({}, "name")).toThrow("Expected text in name");
  });
});

describe("timestampOrNull", () => {
  it("maps null and undefined to null, otherwise delegates to timestamp", () => {
    expect(timestampOrNull({ at: null }, "at")).toBeNull();
    expect(timestampOrNull({}, "at")).toBeNull();
    expect(timestampOrNull({ at: new Date("2026-01-02T03:04:05Z") }, "at")).toBe("2026-01-02T03:04:05.000Z");
    expect(() => timestampOrNull({ at: "garbage" }, "at")).toThrow("Expected timestamp in at");
  });
});

describe("evidenceArray", () => {
  it("accepts arrays and JSON text arrays", () => {
    expect(evidenceArray([])).toEqual([]);
    expect(evidenceArray("[]")).toEqual([]);
    expect(evidenceArray([{ kind: "alternative", summary: "x", weight: 0.5 }])).toHaveLength(1);
  });
  it("rejects null, objects and corrupt JSON", () => {
    expect(() => evidenceArray(null)).toThrow("Expected evidence array");
    expect(() => evidenceArray({})).toThrow("Expected evidence array");
    expect(() => evidenceArray("{")).toThrow("Expected valid JSON");
    expect(() => evidenceArray([null])).toThrow("Expected evidence item");
    expect(() => evidenceArray([{ kind: "bogus", summary: "x", weight: 1 }])).toThrow("Expected evidence item");
    expect(() => evidenceArray([{ kind: "alternative", summary: "x", weight: "1" }])).toThrow("Expected evidence item");
  });
});

describe("roleValue", () => {
  it("accepts known roles and rejects others", () => {
    expect(roleValue("auditor")).toBe("auditor");
    expect(() => roleValue("root")).toThrow("Unknown role: root");
  });
});

describe("legalBasisValue", () => {
  it("accepts known legal bases and rejects others", () => {
    expect(legalBasisValue("consent")).toBe("consent");
    expect(() => legalBasisValue("vibes")).toThrow("Unknown legal basis: vibes");
  });
});

describe("editionValue", () => {
  it("accepts known editions and rejects unknown ones", () => {
    expect(editionValue("mil")).toBe("mil");
    expect(() => editionValue("gov")).toThrow("Unknown edition: gov");
  });
});

describe("oneOf", () => {
  it("accepts allowed values and rejects others", () => {
    expect(oneOf("decided", ["pending", "decided"] as const, "review status")).toBe("decided");
    expect(() => oneOf("done", ["pending", "decided"] as const, "review status")).toThrow("Unknown review status: done");
  });
});

describe("attestationValue", () => {
  const ok = { outcome: "allowed", matchRan: false, message: "ok" };

  it("accepts objects and JSON text with the required fields", () => {
    expect(attestationValue(ok)).toEqual(ok);
    expect(attestationValue(JSON.stringify(ok))).toEqual(ok);
  });

  it("rejects null, arrays, bad outcome and missing fields", () => {
    expect(() => attestationValue(null)).toThrow("Expected audit attestation object");
    expect(() => attestationValue([])).toThrow("Expected audit attestation object");
    expect(() => attestationValue({ ...ok, outcome: "maybe" })).toThrow("Expected valid attestation outcome");
    expect(() => attestationValue({ ...ok, matchRan: "no" })).toThrow("Expected valid attestation matchRan and message");
    expect(() => attestationValue({ outcome: "denied", matchRan: true })).toThrow("Expected valid attestation matchRan and message");
  });
});

describe("fairnessReportValue", () => {
  const ok = {
    releaseId: "r1",
    model: "m",
    byGroup: {},
    metrics: { demographic_parity_difference: 0.1, equalized_odds_difference: 0.2 },
    passesLocalThreshold: true,
  };

  it("accepts objects and JSON text with the required fields", () => {
    expect(fairnessReportValue(ok)).toEqual(ok);
    expect(fairnessReportValue(JSON.stringify(ok))).toEqual(ok);
  });

  it("rejects null, arrays and missing or malformed fields", () => {
    expect(() => fairnessReportValue(null)).toThrow("Expected fairness report object");
    expect(() => fairnessReportValue([])).toThrow("Expected fairness report object");
    expect(() => fairnessReportValue({ ...ok, releaseId: 1 })).toThrow("releaseId");
    expect(() => fairnessReportValue({ ...ok, byGroup: [] })).toThrow("byGroup");
    expect(() => fairnessReportValue({ ...ok, metrics: { demographic_parity_difference: "x" } })).toThrow("metrics");
  });
});
