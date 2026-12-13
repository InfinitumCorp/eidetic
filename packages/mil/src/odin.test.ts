// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { HttpOdinPort, localOdinNotice } from "./odin.js";

const notice = {
  purposeCode: "personnel_record_reconciliation",
  datasetId: "personnel_records",
  consentReceiptHash: "ab".repeat(32),
  subjectCid: "cid://infinitum/fixture-avery-quinn",
  recordRef: "badge-1044",
};

describe("ODIN personnel record notice", () => {
  it("returns a review ticket and accepts no biometric field", () => {
    const receipt = localOdinNotice(notice);
    expect(receipt).toMatchObject({ system: "ODIN", status: "pending_human_review", biometricAccepted: false, matchRan: false });
    expect(receipt.ticket).toMatch(/^odin_[a-f0-9]{32}$/);
    expect(JSON.stringify(receipt)).not.toMatch(/embedding|template|image/);
    expect(() => localOdinNotice({ ...notice, embedding: [0.1, 0.2] } as never)).toThrow(/biometric field/);
    expect(() => localOdinNotice({ ...notice, purposeCode: "watchlist_scan" })).toThrow(/does not run that workflow/);
    expect(() => localOdinNotice({ ...notice, datasetId: "public_cameras" })).toThrow(/refused that dataset/);
    expect(() => localOdinNotice({ ...notice, consentReceiptHash: "not-a-hash" })).toThrow(/consent-receipt hash/);
  });

  it("keeps the same ticket for the same notice and omits an unnamed gallery subject", () => {
    const gallery = { purposeCode: notice.purposeCode, datasetId: notice.datasetId, consentReceiptHash: notice.consentReceiptHash };
    expect(localOdinNotice(gallery).ticket).toBe(localOdinNotice(gallery).ticket);
    expect(localOdinNotice(gallery)).not.toHaveProperty("subjectCid");
  });

  it("refuses an identification from the sidecar and does not follow a redirect", async () => {
    const seen: RequestInit[] = [];
    const identifying = new HttpOdinPort("http://127.0.0.1:9/odin", (_url, init) => {
      seen.push(init ?? {});
      return Promise.resolve(new Response(JSON.stringify({ accepted: true, ticket: "odin_" + "ab".repeat(16), embedding: [1, 2, 3] }), { status: 200 }));
    });
    await expect(identifying.notice(notice)).rejects.toThrow(/identification result/);
    expect(seen[0]?.redirect).toBe("error");
    expect(JSON.parse(String(seen[0]?.body))).not.toHaveProperty("image");

    const candidates = new HttpOdinPort("http://127.0.0.1:9/odin", () =>
      Promise.resolve(new Response(JSON.stringify({ accepted: true, ticket: "odin_" + "cd".repeat(16), candidates: [] }), { status: 200 })),
    );
    await expect(candidates.notice(notice)).rejects.toThrow(/identification result/);

    const down = new HttpOdinPort("http://127.0.0.1:9/odin", () => Promise.reject(new Error("down")));
    await expect(down.notice(notice)).rejects.toMatchObject({ code: "ODIN_UNAVAILABLE" });

    const ticket = "odin_" + "ef".repeat(16);
    const ok = new HttpOdinPort("http://127.0.0.1:9/odin", () =>
      Promise.resolve(new Response(JSON.stringify({ accepted: true, ticket }), { status: 200 })),
    );
    await expect(ok.notice(notice)).resolves.toMatchObject({ ticket, biometricAccepted: false, matchRan: false });
  });
});
