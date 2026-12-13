// © Infinitum Corporation®. All rights reserved.

import { EideticError, type DenialCode } from "@eidetic/contracts";
import { MIL_DISABLED, MIL_UNSHIPPED } from "./messages.js";
import { isMilPurposeCode } from "./purposes.js";

export { MIL_DISABLED, MIL_UNSHIPPED } from "./messages.js";
export { createOdinPort, HttpOdinPort, localOdinNotice, localOdinPort, type OdinNotice, type OdinPort, type OdinReceipt } from "./odin.js";
export { MIL_PURPOSES, isMilPurposeCode, milPurposeWithinShipment, shippedMilPurpose } from "./purposes.js";

export function evaluateMilEdition(
  edition: string,
  milEnabled: boolean,
): { blocked: false } | { blocked: true; code: DenialCode; message: string } {
  if (edition !== "mil") return { blocked: false };
  if (!milEnabled) return { blocked: true, code: "MIL_NOT_ENABLED", message: MIL_DISABLED };
  return { blocked: false };
}

/**
 * Edition gate for a search. A business purpose asked for under the MIL edition
 * is left to the edition check. An unknown MIL purpose is refused here, before
 * a match. The two shipped purposes continue into consent and human review.
 */
export function evaluateMilWorkflow(input: {
  edition: string;
  milEnabled: boolean;
  purpose: { code: string; edition: string } | null;
}): { blocked: false } | { blocked: true; code: DenialCode; message: string } {
  if (input.edition !== "mil") return { blocked: false };
  if (!input.milEnabled) return { blocked: true, code: "MIL_NOT_ENABLED", message: MIL_DISABLED };
  if (input.purpose && input.purpose.edition === "mil" && !isMilPurposeCode(input.purpose.code)) {
    return { blocked: true, code: "MIL_NOT_IMPLEMENTED", message: MIL_UNSHIPPED };
  }
  return { blocked: false };
}

export function refuseMilitaryWorkflow(): never {
  throw new EideticError("MIL_NOT_IMPLEMENTED", MIL_UNSHIPPED, 403, false);
}
