// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { HttpFidesConsentPort, LocalFidesConsentPort, buildConsentReceipt } from "./index.js";

describe("consent receipts", () => {
  it("builds a VC-shaped receipt with a hash and no biometric material", () => {
    const receipt = buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    });
    expect(receipt.type).toEqual(["VerifiableCredential", "ConsentReceipt"]);
    expect(receipt.proof.payloadHash).toMatch(/^[a-f0-9]{64}$/);
    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toMatch(/embedding|imageBase64|templateRef/i);
    expect(receipt.credentialSubject.id).toBe("cid://infinitum/fixture-avery-quinn");
  });

  it("keeps Fides optional and fails closed when a configured export rejects the receipt", async () => {
    await expect(new LocalFidesConsentPort().pushPreference(buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    }))).resolves.toEqual({ status: "not_configured", authoritative: "local" });

    const refusing = new HttpFidesConsentPort("http://fides.local/consent", async () => new Response("no", { status: 400 }));
    await expect(refusing.pushPreference(buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    }))).rejects.toThrow(/Fides refused/);
  });
});

describe("receipt hashing", () => {
  it("hashes the same consent the same way when a dataset id is repeated", () => {
    const base = { cid: "cid://infinitum/one", purposeCode: "record_reconciliation", legalBasis: "consent" as const, status: "granted" as const, at: "2026-12-02T00:00:00.000Z" };
    const once = buildConsentReceipt({ ...base, datasetIds: ["b", "a"] });
    const twice = buildConsentReceipt({ ...base, datasetIds: ["a", "b", "a"] });
    expect(twice.credentialSubject.datasetIds).toEqual(["a", "b"]);
    expect(twice.proof.payloadHash).toBe(once.proof.payloadHash);
  });
});

describe("Fides timeouts", () => {
  it("gives up on a Fides that does not answer instead of holding the enrollment open", async () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const port = new HttpFidesConsentPort("http://fides.internal/api/v1/consent", hang, 20);
    const receipt = buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    });
    await expect(port.pushPreference(receipt)).rejects.toMatchObject({ code: "CONSENT_REQUIRED", httpStatus: 502 });
  });

  it("refuses with a 502 instead of a bare error when Fides cannot be reached", async () => {
    const unreachable = async () => {
      throw new TypeError("fetch failed");
    };
    const port = new HttpFidesConsentPort("http://fides.internal/api/v1/consent", unreachable);
    const receipt = buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    });
    await expect(port.pushPreference(receipt)).rejects.toMatchObject({
      name: "EideticError",
      code: "CONSENT_REQUIRED",
      httpStatus: 502,
    });
  });

  it("does not follow redirects with the receipt and releases the response body", async () => {
    const seen: RequestInit[] = [];
    let cancelled = false;
    const ok = async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      const body = new ReadableStream({ cancel: () => { cancelled = true; } });
      return new Response(body, { status: 200 });
    };
    const port = new HttpFidesConsentPort("http://fides.internal/api/v1/consent", ok);
    const receipt = buildConsentReceipt({
      cid: "cid://infinitum/fixture-avery-quinn",
      purposeCode: "record_reconciliation",
      datasetIds: ["workforce_records"],
      legalBasis: "consent",
      status: "granted",
      at: "2026-11-07T12:00:00.000Z",
    });
    await expect(port.pushPreference(receipt)).resolves.toEqual({ status: "queued", authoritative: "local" });
    expect(seen[0]?.redirect).toBe("error");
    expect(cancelled).toBe(true);
  });
});
