// © Infinitum Corporation®. All rights reserved.
// The InsightFace sidecar can only name people it was given in the consented gallery.

import { describe, expect, it } from "vitest";
import { EideticError } from "@eidetic/contracts";
import { InsightFaceSidecar, MemoryBiometricStore, OpenCvMediaPipeQualityGate, syntheticFixture } from "./index.js";

describe("InsightFace sidecar match", () => {
  it("drops candidates outside the gallery, duplicates and scores outside [0, 1]", async () => {
    const store = new MemoryBiometricStore();
    let call = 0;
    const sidecar = new InsightFaceSidecar({
      endpoint: "http://sidecar.invalid/match",
      store,
      ids: () => `t${(call += 1)}`,
      fetchImpl: async (_url, init) => {
        // Biometric requests never follow a redirect away from the configured sidecar.
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body)) as { op: string };
        const payload =
          body.op === "enroll"
            ? { quality: 0.9 }
            : {
                scores: [
                  { cid: "cid://infinitum/not-consented", confidence: 0.99 },
                  { cid: "cid://infinitum/consented", confidence: 0.8 },
                  { cid: "cid://infinitum/consented", confidence: 0.7 },
                  { cid: "cid://infinitum/also-consented", confidence: Number.NaN },
                  { cid: "cid://infinitum/also-consented", confidence: 1.5 },
                ],
              };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const one = await sidecar.enroll(syntheticFixture("avery-quinn"));
    const two = await sidecar.enroll(syntheticFixture("jordan-blake"));
    const report = await sidecar.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/consented", templateRef: one.templateRef, recordAttributes: {} },
        { cid: "cid://infinitum/also-consented", templateRef: two.templateRef, recordAttributes: {} },
      ],
      topK: 3,
    });
    expect(report.candidates.map((candidate) => [candidate.cid, candidate.confidence, candidate.rank])).toEqual([
      ["cid://infinitum/consented", 0.8, 1],
    ]);
  });
});

const replyWith = (body: string, status = 200) => () => Promise.resolve(new Response(body, { status }));

async function refusal(promise: Promise<unknown>): Promise<EideticError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(EideticError);
  return error as EideticError;
}

describe("sidecar replies that are not a usable answer", () => {
  it("refuses an InsightFace reply that is not a JSON object with the sidecar's 502, not a 500", async () => {
    for (const body of ["<html>bad gateway</html>", "null", "[]", "7"]) {
      const sidecar = new InsightFaceSidecar({ endpoint: "http://sidecar.invalid", store: new MemoryBiometricStore(), fetchImpl: replyWith(body) });
      const error = await refusal(sidecar.enroll(syntheticFixture("avery-quinn")));
      expect([error.code, error.httpStatus]).toEqual(["BIOMETRIC_PAYLOAD_REFUSED", 502]);
    }
  });

  it("refuses an InsightFace enrollment quality outside [0, 1] and stores no template", async () => {
    for (const quality of [-0.1, 1.5, "0.9", null]) {
      const store = new MemoryBiometricStore();
      const sidecar = new InsightFaceSidecar({
        endpoint: "http://sidecar.invalid",
        store,
        ids: () => "t1",
        fetchImpl: replyWith(JSON.stringify({ quality })),
      });
      const error = await refusal(sidecar.enroll(syntheticFixture("avery-quinn")));
      expect(error.code).toBe("BIOMETRIC_PAYLOAD_REFUSED");
      expect(await store.has("templates/t1")).toBe(false);
    }
    const ok = new InsightFaceSidecar({ endpoint: "http://sidecar.invalid", store: new MemoryBiometricStore(), fetchImpl: replyWith("{}") });
    expect((await ok.enroll(syntheticFixture("avery-quinn"))).quality).toBe(0.9);
  });

  it("releases the body of a refused sidecar reply", async () => {
    let cancelled = 0;
    const refusing = () =>
      Promise.resolve(new Response(new ReadableStream({ cancel: () => void (cancelled += 1) }), { status: 500 }));
    const sidecar = new InsightFaceSidecar({ endpoint: "http://sidecar.invalid", store: new MemoryBiometricStore(), fetchImpl: refusing });
    await refusal(sidecar.enroll(syntheticFixture("avery-quinn")));
    const gate = new OpenCvMediaPipeQualityGate({ endpoint: "http://sidecar.invalid", fetchImpl: refusing });
    await refusal(gate.assess(syntheticFixture("avery-quinn")));
    expect(cancelled).toBe(2);
  });

  it("refuses an OpenCV and MediaPipe reply that is not a JSON object with CAPTURE_REJECTED 502", async () => {
    for (const body of ["not json", "null", "[1]"]) {
      const gate = new OpenCvMediaPipeQualityGate({ endpoint: "http://sidecar.invalid", fetchImpl: replyWith(body) });
      const error = await refusal(gate.assess(syntheticFixture("avery-quinn")));
      expect([error.code, error.httpStatus]).toEqual(["CAPTURE_REJECTED", 502]);
    }
  });

  it("does not accept a capture on an out-of-range score and keeps only short text reasons", async () => {
    const assess = (body: unknown) =>
      new OpenCvMediaPipeQualityGate({ endpoint: "http://sidecar.invalid", fetchImpl: replyWith(JSON.stringify(body)) }).assess(
        syntheticFixture("avery-quinn"),
      );
    expect(await assess({ accept: true, score: 7 })).toMatchObject({ accept: false, score: 0 });
    expect(await assess({ accept: true, score: "0.9" })).toMatchObject({ accept: false, score: 0 });
    expect(await assess({ accept: true })).toMatchObject({ accept: true, score: 0 });
    expect(await assess({ accept: true, score: 0.8, reasons: ["Sharp.", 4, "", "x".repeat(400)] })).toMatchObject({
      accept: true,
      score: 0.8,
      reasons: ["Sharp.", "x".repeat(300)],
    });
    // A string is not a list of reasons; it used to be passed on as one.
    expect((await assess({ accept: false, reasons: "blurred" })).reasons).toEqual([
      "OpenCV and MediaPipe sidecar assessed a synthetic fixture.",
    ]);
  });

  it("refuses a photograph at the remote capture check instead of asking about an image it is never sent", async () => {
    let calls = 0;
    const accepting = (() => {
      calls += 1;
      return Promise.resolve(new Response(JSON.stringify({ accept: true, score: 0.95 })));
    }) as unknown as typeof fetch;
    const gate = new OpenCvMediaPipeQualityGate({ endpoint: "http://sidecar.invalid", fetchImpl: accepting, allowOperatorCaptures: true });
    const photograph = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const error = await refusal(gate.assess(photograph));
    expect([error.code, error.httpStatus]).toEqual(["CAPTURE_REJECTED", 422]);
    expect(calls).toBe(0);
    // Fixtures are still checked by the sidecar.
    expect(await gate.assess(syntheticFixture("avery-quinn"))).toMatchObject({ accept: true, score: 0.95 });
    expect(calls).toBe(1);
  });

  it("refuses a photograph at the InsightFace sidecar, which is sent fixture ids only, and skips templates without one", async () => {
    const bodies: Array<{ op?: string; gallery?: unknown[] }> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (body.op === "enroll") return new Response(JSON.stringify({ quality: 0.9 }));
      return new Response(JSON.stringify({ scores: [{ cid: "cid://infinitum/photo-person", confidence: 0.99 }] }));
    }) as unknown as typeof fetch;
    const store = new MemoryBiometricStore();
    const sidecar = new InsightFaceSidecar({ endpoint: "http://sidecar.invalid", store, fetchImpl, allowOperatorCaptures: true });
    const photograph = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    for (const attempt of [
      () => sidecar.enroll(photograph),
      () => sidecar.match({ probe: photograph, gallery: [], topK: 3 }),
      async () => sidecar.assess(photograph),
    ]) {
      const error = await refusal(attempt());
      expect([error.code, error.httpStatus]).toEqual(["CAPTURE_REJECTED", 422]);
    }
    expect(bodies).toHaveLength(0);
    // A template stored for a photograph before this change holds no fixture id: it is not sent, and cannot be named.
    await store.put("templates/photo", Buffer.from(JSON.stringify({ v: 1, fixtureId: null, provider: "insightface-sidecar" })));
    const report = await sidecar.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [{ cid: "cid://infinitum/photo-person", templateRef: "templates/photo", recordAttributes: {} }],
      topK: 3,
    });
    expect(bodies.find((body) => body.op === "match")?.gallery).toEqual([]);
    expect(report.candidates).toEqual([]);
  });
});
