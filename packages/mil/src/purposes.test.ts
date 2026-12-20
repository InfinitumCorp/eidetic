// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { MIL_PURPOSES, isMilPurposeCode, milPurposeWithinShipment, shippedMilPurpose } from "./purposes.js";

const roster = MIL_PURPOSES[0]!;
const records = MIL_PURPOSES[1]!;

describe("MIL purposes", () => {
  it("recognizes only shipped purpose codes", () => {
    expect(isMilPurposeCode("personnel_identity_check")).toBe(true);
    expect(isMilPurposeCode("personnel_record_reconciliation")).toBe(true);
    expect(isMilPurposeCode("watchlist_screening")).toBe(false);
    expect(isMilPurposeCode("")).toBe(false);
    expect(isMilPurposeCode("toString")).toBe(false);
  });

  it("returns undefined for unknown codes and an isolated copy for shipped ones", () => {
    expect(shippedMilPurpose("nope")).toBeUndefined();
    const copy = shippedMilPurpose(roster.code)!;
    expect(copy).toEqual(roster);
    copy.datasetIds.push("x");
    copy.legalBases.push("contract");
    copy.allowedRoles.push("admin");
    expect(roster.datasetIds).toEqual(["personnel_roster"]);
    expect(roster.legalBases).toEqual(["consent"]);
    expect(roster.allowedRoles).toEqual(["operator"]);
  });

  it("accepts the shipped definitions and narrowing", () => {
    for (const purpose of MIL_PURPOSES) expect(milPurposeWithinShipment(purpose)).toBe(true);
    expect(milPurposeWithinShipment({ ...records, legalBases: ["contract"] })).toBe(true);
    expect(milPurposeWithinShipment({ ...records, active: false })).toBe(true);
  });

  it("refuses unknown codes, widened legal bases, cross-purpose datasets and emptied lists", () => {
    expect(milPurposeWithinShipment({ ...roster, code: "watchlist_screening" })).toBe(false);
    expect(milPurposeWithinShipment({ ...roster, legalBases: ["consent", "contract"] })).toBe(false);
    expect(milPurposeWithinShipment({ ...roster, datasetIds: ["personnel_records"] })).toBe(false);
    expect(milPurposeWithinShipment({ ...roster, datasetIds: [] })).toBe(false);
    expect(milPurposeWithinShipment({ ...roster, legalBases: [] })).toBe(false);
    expect(milPurposeWithinShipment({ ...roster, allowedRoles: [] })).toBe(false);
  });
});
