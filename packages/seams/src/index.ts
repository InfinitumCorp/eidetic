// © Infinitum Corporation®. All rights reserved.

import { EideticError } from "@eidetic/contracts";
import { RasterioSiteContextPort, describeSiteAsset, type SiteAsset } from "@eidetic/geo";

export { RasterioSiteContextPort, describeSiteAsset, type SiteAsset };

export interface IntegrationSeam {
  system: "HRVST" | "SPECTRE" | "METATRON" | "VEIL" | "FIRMAMENT" | "ODIN";
  status: "interface_only" | "local";
  summary: string;
}

export const SEAMS: IntegrationSeam[] = [
  {
    system: "HRVST",
    status: "interface_only",
    summary: "Permissioned identity context for captures the organization already holds.",
  },
  {
    system: "SPECTRE",
    status: "interface_only",
    summary: "Authorized identity matching inside an operator's own records. +SPCTR is the same seam.",
  },
  {
    system: "METATRON",
    status: "interface_only",
    summary: "Identity context for tracks an organization is already authorized to hold.",
  },
  {
    system: "VEIL",
    status: "interface_only",
    summary: "Cumulus://ID™ enrollment and consent capture.",
  },
  {
    system: "FIRMAMENT",
    status: "interface_only",
    summary: "Tamper-evident audit. This MVP writes a local hash-chained log with Merkle checkpoints.",
  },
  {
    system: "ODIN",
    status: "local",
    summary:
      "Personnel record notice for ei·det·ic MIL™. Accepts a purpose, a dataset, and a consent-receipt hash. Images, templates, and embeddings are refused. A human reviewer still decides every identity check.",
  },
];

export interface EidtReceipt {
  network: "base";
  asset: "EIDT";
  broadcast: false;
  attestationHash: string;
  reason: string;
}

/** Marketing stub. Accepts a sha256 consent-receipt hash and does not broadcast it. */
export function attestConsentHash(attestationHash: string): EidtReceipt {
  // The type check matters: RegExp.test() turns its argument into text, so a one-element array or an object with a
  // toString() that looks like a hash would pass and be carried into the receipt, along with anything else it holds.
  if (typeof attestationHash !== "string" || !/^[a-f0-9]{64}$/.test(attestationHash)) {
    throw new EideticError(
      "BIOMETRIC_PAYLOAD_REFUSED",
      "$EIDT on Base accepts a consent-receipt attestation hash only. Biometric payloads are refused and nothing is broadcast.",
      400,
      false,
    );
  }
  return {
    network: "base",
    asset: "EIDT",
    broadcast: false,
    attestationHash,
    reason: "Marketing stub. The hash was not sent to Base. Biometric data never goes on-chain.",
  };
}

