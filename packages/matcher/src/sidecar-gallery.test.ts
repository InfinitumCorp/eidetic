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

  it("ranks sidecar scores best first and applies topK, so a negative or non-finite topK returns no candidates", async () => {
    const store = new MemoryBiometricStore();
    let call = 0;
    const cids = ["cid://infinitum/a", "cid://infinitum/b", "cid://infinitum/c"];
    const sidecar = new InsightFaceSidecar({
      endpoint: "http://sidecar.invalid/match",
      store,
      ids: () => `t${(call += 1)}`,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { op: string };
        const payload =
          body.op === "enroll"
            ? { quality: 0.9 }
            : { scores: [{ cid: cids[0], confidence: 0.2 }, { cid: cids[1], confidence: 0.9 }, { cid: cids[2], confidence: 0.5 }] };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const gallery: Array<{ cid: string; templateRef: string; recordAttributes: Record<string, string> }> = [];
    for (const cid of cids) gallery.push({ cid, templateRef: (await sidecar.enroll(syntheticFixture("avery-quinn"))).templateRef, recordAttributes: {} });
    const run = async (topK: number) =>
      (await sidecar.match({ probe: syntheticFixture("avery-quinn"), gallery, topK })).candidates.map((candidate) => [candidate.cid, candidate.rank]);
    expect(await run(2)).toEqual([[cids[1], 1], [cids[2], 2]]);
    expect(await run(2.9)).toHaveLength(2);
    for (const topK of [-1, 0, Number.NaN]) expect(await run(topK)).toEqual([]);
  });

  it("does not send gallery members with a missing or non-object template to the sidecar, so they cannot be returned", async () => {
    const store = new MemoryBiometricStore();
    await store.put("templates/null", Buffer.from("null"));
    await store.put("templates/garbage", Buffer.from("not json"));
    await store.put("templates/array", Buffer.from("[]"));
    let call = 0;
    let sent: Array<{ cid: string }> = [];
    const sidecar = new InsightFaceSidecar({
      endpoint: "http://sidecar.invalid/match",
      store,
      ids: () => `t${(call += 1)}`,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { op: string; gallery?: Array<{ cid: string }> };
        if (body.op === "match") sent = body.gallery ?? [];
        const payload =
          body.op === "enroll"
            ? { quality: 0.9 }
            : {
                scores: [
                  { cid: "cid://infinitum/null", confidence: 0.99 },
                  { cid: "cid://infinitum/garbage", confidence: 0.98 },
                  { cid: "cid://infinitum/missing", confidence: 0.97 },
                  { cid: "cid://infinitum/array", confidence: 0.96 },
                  { cid: "cid://infinitum/good", confidence: 0.6 },
                ],
              };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const good = await sidecar.enroll(syntheticFixture("avery-quinn"));
    const report = await sidecar.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/null", templateRef: "templates/null", recordAttributes: {} },
        { cid: "cid://infinitum/garbage", templateRef: "templates/garbage", recordAttributes: {} },
        { cid: "cid://infinitum/missing", templateRef: "templates/missing", recordAttributes: {} },
        { cid: "cid://infinitum/array", templateRef: "templates/array", recordAttributes: {} },
        { cid: "cid://infinitum/good", templateRef: good.templateRef, recordAttributes: {} },
      ],
      topK: 5,
    });
    expect(sent.map((member) => member.cid)).toEqual(["cid://infinitum/good"]);
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/good"]);
  });

  it("sends each gallery person to the sidecar once, using the first readable template", async () => {
    const store = new MemoryBiometricStore();
    await store.put("templates/bad", Buffer.from("not json"));
    let call = 0;
    let sent: Array<{ cid: string }> = [];
    const sidecar = new InsightFaceSidecar({
      endpoint: "http://sidecar.invalid/match",
      store,
      ids: () => `t${(call += 1)}`,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { op: string; gallery?: Array<{ cid: string }> };
        if (body.op === "match") sent = body.gallery ?? [];
        const payload = body.op === "enroll" ? { quality: 0.9 } : { scores: [{ cid: "cid://infinitum/a", confidence: 0.7 }] };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const good = await sidecar.enroll(syntheticFixture("avery-quinn"));
    const report = await sidecar.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/a", templateRef: "templates/bad", recordAttributes: {} },
        { cid: "cid://infinitum/a", templateRef: good.templateRef, recordAttributes: {} },
        { cid: "cid://infinitum/a", templateRef: good.templateRef, recordAttributes: {} },
      ],
      topK: 5,
    });
    expect(sent.map((member) => member.cid)).toEqual(["cid://infinitum/a"]);
    expect(report.candidates).toHaveLength(1);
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
});
