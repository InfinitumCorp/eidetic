// © Infinitum Corporation®. All rights reserved.
// ODIN accepts a purpose, a dataset, and a consent-receipt hash. It does not
// accept an image, a template, or an embedding, and it does not return a match.

import { EideticError, canonicalJson, sha256Hex } from "@eidetic/contracts";
import { MIL_UNSHIPPED } from "./messages.js";
import { shippedMilPurpose } from "./purposes.js";

const BIOMETRIC_KEY = /image|template|embedding|vector|biometric|pixel|photo|probe|face|weight|descriptor|gallery/i;
const HASH = /^[a-f0-9]{64}$/;
const CID = /^cid:\/\/infinitum\/[a-z0-9-]{3,80}$/;
const DATASET = /^[a-z][a-z0-9_]{2,64}$/;
const RECORD_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const TICKET = /^odin_[a-f0-9]{32}$/;

export interface OdinNotice {
  purposeCode: string;
  datasetId: string;
  /** SHA-256 of a consent receipt, or of the consented gallery scope. Not a biometric. */
  consentReceiptHash: string;
  /** Set only when the search names one subject who already consented. */
  subjectCid?: string;
  /** Optional operational id already allowed on a subject record, such as a badge. */
  recordRef?: string;
}

export interface OdinReceipt {
  system: "ODIN";
  ticket: string;
  status: "pending_human_review";
  biometricAccepted: false;
  matchRan: false;
}

export interface OdinPort {
  notice(input: OdinNotice): Promise<OdinReceipt>;
}

export function assertOdinNotice(input: OdinNotice): OdinNotice {
  const raw = input as unknown as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (BIOMETRIC_KEY.test(key)) {
      throw new EideticError(
        "BIOMETRIC_PAYLOAD_REFUSED",
        "ODIN refused a biometric field. The match did not run.",
        403,
        false,
      );
    }
  }
  const shipped = shippedMilPurpose(input.purposeCode);
  if (!shipped) {
    throw new EideticError("MIL_NOT_IMPLEMENTED", MIL_UNSHIPPED, 403, false);
  }
  if (!DATASET.test(input.datasetId) || !shipped.datasetIds.includes(input.datasetId)) {
    throw new EideticError("DATASET_OUT_OF_SCOPE", "ODIN refused that dataset. The match did not run.", 403, false);
  }
  if (typeof input.consentReceiptHash !== "string" || !HASH.test(input.consentReceiptHash)) {
    throw new EideticError(
      "BIOMETRIC_PAYLOAD_REFUSED",
      "ODIN accepts a consent-receipt hash only. The match did not run.",
      403,
      false,
    );
  }
  if (input.subjectCid !== undefined && !CID.test(input.subjectCid)) {
    throw new EideticError("VALIDATION", "ODIN refused that subject id. The match did not run.", 422, false);
  }
  if (input.recordRef !== undefined && !RECORD_REF.test(input.recordRef)) {
    throw new EideticError("SENSITIVE_ATTRIBUTE", "ODIN refused that record reference. The match did not run.", 422, false);
  }
  return {
    purposeCode: input.purposeCode,
    datasetId: input.datasetId,
    consentReceiptHash: input.consentReceiptHash,
    ...(input.subjectCid ? { subjectCid: input.subjectCid } : {}),
    ...(input.recordRef ? { recordRef: input.recordRef } : {}),
  };
}

export function localOdinNotice(input: OdinNotice): OdinReceipt {
  const notice = assertOdinNotice(input);
  return {
    system: "ODIN",
    ticket: `odin_${sha256Hex(canonicalJson(notice)).slice(0, 32)}`,
    status: "pending_human_review",
    biometricAccepted: false,
    matchRan: false,
  };
}

export const localOdinPort: OdinPort = {
  async notice(input) {
    return localOdinNotice(input);
  },
};

function rejectIdentification(value: unknown): void {
  if (Array.isArray(value)) {
    if (value.length > 8 && value.every((item) => typeof item === "number")) {
      throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", "ODIN returned a numeric vector. The match did not run.", 403, false);
    }
    for (const item of value) rejectIdentification(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (BIOMETRIC_KEY.test(key) || key === "candidates" || key === "confidence" || key === "cid") {
      throw new EideticError(
        "BIOMETRIC_PAYLOAD_REFUSED",
        "ODIN returned an identification result. The match did not run.",
        403,
        false,
      );
    }
    rejectIdentification(child);
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Optional sidecar. The body is the notice only. A redirect is not an acknowledgement.
 * The reply may only be `{ accepted: true, ticket: "odin_<32 hex>" }`.
 */
export class HttpOdinPort implements OdinPort {
  constructor(
    private readonly url: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = 5_000,
  ) {}

  async notice(input: OdinNotice): Promise<OdinReceipt> {
    const notice = assertOdinNotice(input);
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(notice),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new EideticError("ODIN_UNAVAILABLE", "ODIN was unreachable. The match did not run.", 503, false);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new EideticError(
        "ODIN_UNAVAILABLE",
        "ODIN did not accept the personnel record notice. The match did not run.",
        503,
        false,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new EideticError("ODIN_UNAVAILABLE", "ODIN did not return a readable notice. The match did not run.", 503, false);
    }
    rejectIdentification(body);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new EideticError("ODIN_UNAVAILABLE", "ODIN did not return a readable notice. The match did not run.", 503, false);
    }
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length !== 2 ||
      !Object.hasOwn(record, "accepted") ||
      !Object.hasOwn(record, "ticket") ||
      record.accepted !== true ||
      typeof record.ticket !== "string" ||
      !TICKET.test(record.ticket)
    ) {
      throw new EideticError("ODIN_UNAVAILABLE", "ODIN did not return a review ticket. The match did not run.", 503, false);
    }
    return {
      system: "ODIN",
      ticket: record.ticket,
      status: "pending_human_review",
      biometricAccepted: false,
      matchRan: false,
    };
  }
}

export function createOdinPort(url?: string): OdinPort {
  return url ? new HttpOdinPort(url) : localOdinPort;
}
