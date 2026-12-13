// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { MIL_PURPOSES, evaluateMilEdition, evaluateMilWorkflow, milPurposeWithinShipment, refuseMilitaryWorkflow } from "./index.js";

describe("ei·det·ic MIL™ boundary", () => {
  it("lets civilian and business editions through", () => {
    expect(evaluateMilEdition("business", false)).toEqual({ blocked: false });
    expect(evaluateMilEdition("civilian", true)).toEqual({ blocked: false });
    expect(evaluateMilWorkflow({ edition: "business", milEnabled: false, purpose: null })).toEqual({ blocked: false });
  });

  it("fails closed when the flag is off", () => {
    expect(evaluateMilEdition("mil", false)).toMatchObject({ blocked: true, code: "MIL_NOT_ENABLED" });
    expect(evaluateMilWorkflow({ edition: "mil", milEnabled: false, purpose: MIL_PURPOSES[0] })).toMatchObject({
      code: "MIL_NOT_ENABLED",
    });
  });

  it("ships two personnel workflows and refuses anything else on the MIL edition", () => {
    expect(MIL_PURPOSES.map((purpose) => purpose.code)).toEqual([
      "personnel_identity_check",
      "personnel_record_reconciliation",
    ]);
    expect(evaluateMilEdition("mil", true)).toEqual({ blocked: false });
    expect(evaluateMilWorkflow({ edition: "mil", milEnabled: true, purpose: MIL_PURPOSES[0] })).toEqual({ blocked: false });
    expect(evaluateMilWorkflow({ edition: "mil", milEnabled: true, purpose: MIL_PURPOSES[1] })).toEqual({ blocked: false });
    expect(
      evaluateMilWorkflow({
        edition: "mil",
        milEnabled: true,
        purpose: { code: "unit_roster_probe", edition: "mil" },
      }),
    ).toMatchObject({ code: "MIL_NOT_IMPLEMENTED" });
    // A business purpose under the MIL edition is an edition mismatch, decided later.
    expect(
      evaluateMilWorkflow({
        edition: "mil",
        milEnabled: true,
        purpose: { code: "record_reconciliation", edition: "business" },
      }),
    ).toEqual({ blocked: false });
    expect(() => refuseMilitaryWorkflow()).toThrow(/does not run that workflow/);
  });

  it("lets an admin narrow a shipped purpose and refuses a wider one", () => {
    const shipped = MIL_PURPOSES[0];
    expect(milPurposeWithinShipment({ ...shipped, active: false, legalBases: ["consent"] })).toBe(true);
    expect(milPurposeWithinShipment({ ...shipped, datasetIds: ["personnel_roster", "watch_feed"] })).toBe(false);
    expect(milPurposeWithinShipment({ ...shipped, edition: "business" })).toBe(false);
    expect(milPurposeWithinShipment({ ...shipped, allowedRoles: ["operator", "admin"] })).toBe(false);
  });
});
