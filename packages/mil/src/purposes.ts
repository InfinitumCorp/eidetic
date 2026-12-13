// © Infinitum Corporation®. All rights reserved.

import type { PurposeDefinition } from "@eidetic/contracts";

/**
 * The only MIL workflows this release runs. Both are consent-gated personnel
 * checks. A reviewer still decides every result. Covert identification,
 * watchlists, and surveillance are not purposes here.
 */
export const MIL_PURPOSES: readonly PurposeDefinition[] = [
  {
    code: "personnel_identity_check",
    title: "Personnel identity check",
    description:
      "Confirm an enrolled person who consented to an authorized personnel identity check. A different person reviews every result. Biometric templates stay in the sealed store.",
    edition: "mil",
    legalBases: ["consent"],
    datasetIds: ["personnel_roster"],
    allowedRoles: ["operator"],
    active: true,
  },
  {
    code: "personnel_record_reconciliation",
    title: "Personnel record reconciliation",
    description:
      "Reconcile a personnel record the subject consented to share with a capture the organization already holds. A different person reviews every result. Biometric templates stay in the sealed store.",
    edition: "mil",
    legalBases: ["consent", "contract"],
    datasetIds: ["personnel_records"],
    allowedRoles: ["operator"],
    active: true,
  },
];

const BY_CODE = new Map(MIL_PURPOSES.map((purpose) => [purpose.code, purpose]));

export function isMilPurposeCode(code: string): boolean {
  return BY_CODE.has(code);
}

export function shippedMilPurpose(code: string): PurposeDefinition | undefined {
  const purpose = BY_CODE.get(code);
  return purpose ? { ...purpose, datasetIds: [...purpose.datasetIds], legalBases: [...purpose.legalBases], allowedRoles: [...purpose.allowedRoles] } : undefined;
}

/**
 * An admin may narrow a shipped purpose (drop a dataset, a legal basis, or deactivate it).
 * They may not add a dataset, a role, a legal basis, or retarget the code at another edition.
 */
export function milPurposeWithinShipment(purpose: PurposeDefinition): boolean {
  const shipped = BY_CODE.get(purpose.code);
  if (!shipped || purpose.edition !== "mil") return false;
  if (purpose.datasetIds.length === 0 || purpose.legalBases.length === 0 || purpose.allowedRoles.length === 0) return false;
  if (purpose.datasetIds.some((datasetId) => !shipped.datasetIds.includes(datasetId))) return false;
  if (purpose.legalBases.some((basis) => !shipped.legalBases.includes(basis))) return false;
  if (purpose.allowedRoles.some((role) => !shipped.allowedRoles.includes(role))) return false;
  return true;
}
