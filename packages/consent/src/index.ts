// © Infinitum Corporation®. All rights reserved.

import { EideticError, canonicalJson, sha256Hex, type LegalBasis } from "@eidetic/contracts";

export interface ConsentReceiptCredential {
  "@context": ["https://www.w3.org/2018/credentials/v1"];
  type: ["VerifiableCredential", "ConsentReceipt"];
  issuer: "urn:infinitum:eidetic:local-issuer";
  issuanceDate: string;
  credentialSubject: {
    id: string;
    purposeCode: string;
    datasetIds: string[];
    legalBasis: LegalBasis;
    status: "granted" | "withdrawn";
    expiresAt?: string;
  };
  proof: {
    type: "Sha256Attestation";
    created: string;
    proofPurpose: "assertionMethod";
    verificationMethod: "urn:infinitum:eidetic:local-issuer#sha256";
    payloadHash: string;
  };
}

export function buildConsentReceipt(input: {
  cid: string;
  purposeCode: string;
  datasetIds: string[];
  legalBasis: LegalBasis;
  status: "granted" | "withdrawn";
  at: string;
  expiresAt?: string | null;
}): ConsentReceiptCredential {
  const credentialSubject: ConsentReceiptCredential["credentialSubject"] = {
    id: input.cid,
    purposeCode: input.purposeCode,
    // Sorted and without repeats, so the same consent always hashes the same way.
    datasetIds: [...new Set(input.datasetIds)].sort(),
    legalBasis: input.legalBasis,
    status: input.status,
    // Only present when set, so receipts without an expiry keep their earlier hashes.
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  };
  return {
    "@context": ["https://www.w3.org/2018/credentials/v1"],
    type: ["VerifiableCredential", "ConsentReceipt"],
    issuer: "urn:infinitum:eidetic:local-issuer",
    issuanceDate: input.at,
    credentialSubject,
    proof: {
      type: "Sha256Attestation",
      created: input.at,
      proofPurpose: "assertionMethod",
      verificationMethod: "urn:infinitum:eidetic:local-issuer#sha256",
      payloadHash: sha256Hex(canonicalJson(credentialSubject)),
    },
  };
}

export interface FidesPushResult {
  status: "not_configured" | "queued";
  authoritative: "local";
}

export interface FidesConsentPort {
  readonly system: "fides";
  pushPreference(receipt: ConsentReceiptCredential): Promise<FidesPushResult>;
}

export class LocalFidesConsentPort implements FidesConsentPort {
  readonly system = "fides" as const;

  pushPreference(_receipt: ConsentReceiptCredential): Promise<FidesPushResult> {
    return Promise.resolve({ status: "not_configured", authoritative: "local" });
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpFidesConsentPort implements FidesConsentPort {
  readonly system = "fides" as const;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: FetchLike = fetch,
    /** A Fides call that takes longer fails like an unreachable Fides, instead of holding the enrollment open. */
    private readonly timeoutMs = 10_000,
  ) {}

  async pushPreference(receipt: ConsentReceiptCredential): Promise<FidesPushResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(receipt),
        // A redirect could carry the receipt to another host; Fides is configured by its exact URL.
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Unreachable, timed out or redirected: Fides did not take the receipt. Refuse the same way as a Fides
      // refusal (502, already translated on the desks) instead of an unexplained 500.
      throw fidesRefused();
    }
    // The body is never read; release the connection.
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw fidesRefused();
    return { status: "queued", authoritative: "local" };
  }
}

function fidesRefused(): EideticError {
  return new EideticError("CONSENT_REQUIRED", "Fides refused the consent receipt. The subject was not enrolled.", 502, false);
}
