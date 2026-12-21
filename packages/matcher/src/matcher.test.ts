// © Infinitum Corporation®. All rights reserved.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FilesystemBiometricStore,
  InsightFaceAdapter,
  MemoryBiometricStore,
  MockMatcher,
  createMatcher,
  syntheticFixture,
} from "./index.js";
import { MEDIAPIPE_MODEL_SHA256, pythonMediaPipeSignals } from "./opencv-mediapipe.js";
import { OPENCV_ZOO_MODEL_SHA256, cosine, pythonChildEnv, pythonOpenCvZooInference, readZooResult, sealedEmbedding, topKLimit, syntheticPortraitFixtureId, syntheticPortraitPng } from "./opencv-zoo.js";

function keysOf(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, found));
  else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      found.push(key);
      keysOf(nested, found);
    }
  }
  return found;
}

describe("mock matcher", () => {
  it("scores a matching synthetic fixture high and a different fixture low", async () => {
    const matcher = new MockMatcher(new MemoryBiometricStore());
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    const jordan = await matcher.enroll(syntheticFixture("jordan-blake"));
    const report = await matcher.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: avery.templateRef, recordAttributes: { employeeId: "WQ-1044" } },
        { cid: "cid://infinitum/fixture-jordan-blake", templateRef: jordan.templateRef, recordAttributes: { employeeId: "WQ-2281" } },
      ],
      topK: 2,
      recordHints: { employeeId: "WQ-1044" },
    });
    expect(report.candidates[0]).toMatchObject({ cid: "cid://infinitum/fixture-avery-quinn", confidence: 0.97, rank: 1 });
    expect(report.candidates[1].confidence).toBe(0.18);
    expect(report.candidates[1].evidence.some((item) => item.kind === "alternative")).toBe(true);
    expect(report.candidates[0].evidence.some((item) => item.kind === "record_attribute")).toBe(true);
    expect(keysOf(report)).not.toContain("embedding");
    expect(keysOf(report)).not.toContain("templateRef");
  });

  it("returns a person once even when the gallery lists them twice", async () => {
    const matcher = new MockMatcher(new MemoryBiometricStore());
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    const member = { cid: "cid://infinitum/fixture-avery-quinn", templateRef: avery.templateRef, recordAttributes: {} };
    const report = await matcher.match({ probe: syntheticFixture("avery-quinn"), gallery: [member, { ...member }], topK: 5 });
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual([member.cid]);
  });

  it("applies topK to the mock match, and a negative or non-finite topK returns no candidates instead of the tail", async () => {
    const matcher = new MockMatcher(new MemoryBiometricStore());
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    const jordan = await matcher.enroll(syntheticFixture("jordan-blake"));
    const request = {
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/fixture-jordan-blake", templateRef: jordan.templateRef, recordAttributes: {} },
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: avery.templateRef, recordAttributes: {} },
      ],
    };
    const one = await matcher.match({ ...request, topK: 1 });
    expect(one.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/fixture-avery-quinn"]);
    for (const topK of [-1, Number.NaN, 0]) {
      expect((await matcher.match({ ...request, topK })).candidates).toEqual([]);
    }
  });

  it("skips a sealed template of another embedding size instead of scoring it against a zero-padded vector", async () => {
    const store = new MemoryBiometricStore();
    const matcher = new MockMatcher(store);
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    await store.put("templates/short", Buffer.from('{"v":1,"fixtureId":null,"embedding":[1,0,0]}'));
    const report = await matcher.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/short", templateRef: "templates/short", recordAttributes: {} },
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: avery.templateRef, recordAttributes: {} },
      ],
      topK: 3,
    });
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/fixture-avery-quinn"]);
  });

  it("scores an unnormalised sealed template by direction, not by a raw dot product clamped to 1", async () => {
    const store = new MemoryBiometricStore();
    const matcher = new MockMatcher(store);
    const probe = new Uint8Array(4096).map((_, index) => index % 40);
    const bins = new Array<number>(32).fill(0);
    for (const value of probe) bins[value % 32] += 1;
    const orthogonal = bins.map((_, index) => (index === 0 ? 1 : 0));
    // Same direction as a probe bin 0 only partly, but scaled huge: a raw dot product would clamp to 1.
    orthogonal[1] = 0;
    const huge = orthogonal.map((value) => value * 1e6);
    await store.put("templates/huge", Buffer.from(JSON.stringify({ v: 1, fixtureId: null, embedding: huge })));
    const report = await matcher.match({
      probe,
      gallery: [{ cid: "cid://infinitum/huge", templateRef: "templates/huge", recordAttributes: {} }],
      topK: 1,
    });
    expect(report.candidates[0]?.confidence).toBeLessThan(0.5);
  });

  it("skips a damaged sealed template instead of failing the whole match", async () => {
    const store = new MemoryBiometricStore();
    const matcher = new MockMatcher(store);
    const avery = await matcher.enroll(syntheticFixture("avery-quinn"));
    await store.put("templates/damaged-null", Buffer.from("null"));
    await store.put("templates/damaged-vector", Buffer.from('{"v":1,"fixtureId":null,"embedding":["x"]}'));
    const report = await matcher.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/damaged-null", templateRef: "templates/damaged-null", recordAttributes: {} },
        { cid: "cid://infinitum/damaged-vector", templateRef: "templates/damaged-vector", recordAttributes: {} },
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: avery.templateRef, recordAttributes: {} },
      ],
      topK: 3,
    });
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/fixture-avery-quinn"]);
    expect(sealedEmbedding(null)).toBeNull();
    expect(sealedEmbedding({ embedding: [] })).toBeNull();
    expect(sealedEmbedding({ embedding: [0.1, Number.NaN] })).toBeNull();
    expect(sealedEmbedding({ embedding: [0, 0, 0] })).toBeNull();
    expect(sealedEmbedding({ embedding: [0.1, 0.2] })).toEqual([0.1, 0.2]);
    // eslint-disable-next-line no-sparse-arrays
    expect(sealedEmbedding({ embedding: [, 0.5] })).toBeNull();
    expect(sealedEmbedding({ embedding: [0.1, Infinity] })).toBeNull();
    expect(sealedEmbedding([0.1, 0.2])).toBeNull();
    expect(sealedEmbedding({ embedding: ["0.1", "0.2"] })).toBeNull();
    expect(sealedEmbedding({ embedding: [0.1, null] })).toBeNull();
    expect(sealedEmbedding({ embedding: "0.1,0.2" })).toBeNull();
  });

  it("rejects a tiny capture and purges a template", async () => {
    const matcher = new MockMatcher(new MemoryBiometricStore());
    await expect(matcher.enroll(new Uint8Array(8))).rejects.toThrow(/too small/);
    const enrolled = await matcher.enroll(syntheticFixture("avery-quinn"));
    await matcher.purge(enrolled.templateRef);
    const report = await matcher.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [{ cid: "cid://infinitum/fixture-avery-quinn", templateRef: enrolled.templateRef, recordAttributes: {} }],
      topK: 1,
    });
    expect(report.candidates).toEqual([]);
  });

  it("rejects path traversal in the filesystem store", async () => {
    const store = new FilesystemBiometricStore(path.join(os.tmpdir(), "eidetic-templates"));
    await expect(store.put("templates/../../etc/passwd", new Uint8Array([1]))).rejects.toThrow(/rejected/);
  });

  it("does not call InsightFace without a license and an injected client", async () => {
    let calls = 0;
    const client = {
      enroll: () => {
        calls += 1;
        return Promise.resolve({ templateRef: "templates/licensed", quality: 1 });
      },
      match: () => {
        calls += 1;
        return Promise.reject(new Error("unused"));
      },
    };
    const locked = new InsightFaceAdapter({ licenseAccepted: false, client });
    await expect(locked.enroll(syntheticFixture("avery-quinn"))).rejects.toThrow(/noncommercial/);
    expect(calls).toBe(0);
    const open = new InsightFaceAdapter({ licenseAccepted: true, client });
    await expect(open.enroll(syntheticFixture("avery-quinn"))).resolves.toMatchObject({ templateRef: "templates/licensed" });
    expect(calls).toBe(1);
    // No purge on the client: refused, never a silent success that leaves the template behind.
    await expect(open.purge("templates/licensed")).rejects.toThrow(/cannot delete templates/);
    const purged: string[] = [];
    const withPurge = new InsightFaceAdapter({ licenseAccepted: true, client: { ...client, purge: async (ref: string) => void purged.push(ref) } });
    await withPurge.purge("templates/licensed");
    expect(purged).toEqual(["templates/licensed"]);
  });

  it("keeps mock as the default and refuses InsightFace or MediaPipe without a license, a model, or a sidecar", () => {
    const store = new MemoryBiometricStore();
    const matcher = createMatcher({ mode: "mock", store });
    expect(matcher.model.mode).toBe("mock");
    expect(matcher.assess(syntheticFixture("avery-quinn"))).toMatchObject({ provider: "local-statistical", accept: true });
    expect(() => createMatcher({ mode: "insightface", store, licenseAccepted: true })).toThrow(/noncommercial/);
    // A sidecar URL alone, or with the license flag unset or false, never starts the sidecar.
    expect(() => createMatcher({ mode: "insightface", store, insightfaceUrl: "http://sidecar.invalid/" })).toThrow(/noncommercial/);
    expect(() => createMatcher({ mode: "insightface", store, licenseAccepted: false, insightfaceUrl: "http://sidecar.invalid/" })).toThrow(/noncommercial/);
    expect(() =>
      createMatcher({
        mode: "mock",
        captureProvider: "opencv-mediapipe",
        store,
        opencvMediapipeModelPath: path.join(os.tmpdir(), "eidetic-missing-blaze-face.tflite"),
      }),
    ).toThrow(/not bundled/);
  });

  it("refuses a local MediaPipe model that is not the pinned file", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "eidetic-blaze-"));
    try {
      const model = path.join(directory, "blaze_face_short_range.tflite");
      writeFileSync(model, "not the pinned weights");
      const options = { mode: "mock", captureProvider: "opencv-mediapipe", store: new MemoryBiometricStore(), opencvMediapipeModelPath: model } as const;
      expect(() => createMatcher(options)).toThrow(/SHA-256 mismatch/);
      const sha256 = createHash("sha256").update("not the pinned weights").digest("hex");
      expect(pythonMediaPipeSignals(model, "python3", sha256)).toBeTypeOf("function");
      expect(MEDIAPIPE_MODEL_SHA256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("sends only the synthetic fixture id to a licensed sidecar and drops embeddings", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.embedding) return new Response(JSON.stringify({ embedding: [1, 2, 3] }), { status: 200 });
      if (body.op === "quality") return new Response(JSON.stringify({ score: 0.88, accept: true, reasons: ["sidecar ok"] }), { status: 200 });
      if (body.op === "enroll") return new Response(JSON.stringify({ quality: 0.91 }), { status: 200 });
      return new Response(JSON.stringify({ scores: [{ cid: "cid://infinitum/fixture-avery-quinn", confidence: 0.93 }] }), { status: 200 });
    };
    const sidecarStore = new MemoryBiometricStore();
    await sidecarStore.put("templates/damaged-null", Buffer.from("null"));
    await sidecarStore.put("templates/odd-fixture", Buffer.from('{"v":1,"fixtureId":{"x":1}}'));
    const matcher = createMatcher({
      mode: "insightface",
      captureProvider: "opencv-mediapipe",
      store: sidecarStore,
      licenseAccepted: true,
      insightfaceUrl: "http://sidecar.internal/insightface",
      opencvMediapipeUrl: "http://sidecar.internal/quality",
      fetchImpl,
    });
    await expect(matcher.enroll(new Uint8Array(80))).rejects.toThrow(/Public-figure/);
    expect(bodies).toHaveLength(0);
    const enrolled = await matcher.enroll(syntheticFixture("avery-quinn"));
    const report = await matcher.match({
      probe: syntheticFixture("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/damaged-null", templateRef: "templates/damaged-null", recordAttributes: {} },
        { cid: "cid://infinitum/odd-fixture", templateRef: "templates/odd-fixture", recordAttributes: {} },
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: enrolled.templateRef, recordAttributes: {} },
      ],
      topK: 1,
    });
    expect(report.candidates[0].confidence).toBe(0.93);
    // The damaged template is left out; a non-text fixture id is sent as null, never as the object it held.
    const matchBody = bodies.find((body) => (body as { op?: string }).op === "match") as { gallery: Array<{ cid: string; syntheticFixture: unknown }> };
    expect(matchBody.gallery.map((member) => member.cid)).toEqual(["cid://infinitum/odd-fixture", "cid://infinitum/fixture-avery-quinn"]);
    expect(matchBody.gallery[0].syntheticFixture).toBeNull();
    expect(report.quality.provider).toBe("opencv-mediapipe");
    expect(keysOf(report)).not.toContain("embedding");
    expect(JSON.stringify(bodies)).not.toContain("imageBase64");
    expect(bodies.some((body) => JSON.stringify(body).includes("avery-quinn"))).toBe(true);
  });

  it("OpenCV Zoo match skips templates of another dimension and refuses a non-finite probe embedding", async () => {
    const store = new MemoryBiometricStore();
    let probe: number[] = new Array(8).fill(0.5);
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: probe }) },
    });
    await store.put("templates/short", Buffer.from(JSON.stringify({ embedding: [0.5, 0.5, 0.5] })));
    await store.put("templates/same", Buffer.from(JSON.stringify({ embedding: new Array(8).fill(0.5) })));
    const request = {
      probe: syntheticPortraitPng("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/short", templateRef: "templates/short", recordAttributes: {} },
        { cid: "cid://infinitum/same", templateRef: "templates/same", recordAttributes: {} },
      ],
      topK: 5,
    };
    const report = await matcher.match(request);
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/same"]);
    probe = [...new Array(7).fill(0.5), Number.NaN];
    await expect(matcher.match(request)).rejects.toThrow(/did not find a face/);
  });

  it("OpenCV Zoo enroll refuses a non-finite embedding instead of storing an unmatchable template", async () => {
    const store = new MemoryBiometricStore();
    let embedding: number[] = [...new Array(7).fill(0.5), Number.POSITIVE_INFINITY];
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding }) },
    });
    const image = syntheticPortraitPng("avery-quinn");
    await expect(matcher.enroll(image)).rejects.toThrow(/did not find a face/);
    embedding = new Array(8).fill(0.5);
    const enrolled = await matcher.enroll(image);
    expect(JSON.parse(Buffer.from(await store.get(enrolled.templateRef)).toString("utf8")).embedding).toEqual(embedding);
  });

  it("OpenCV Zoo enroll refuses a too-short or empty embedding and stores nothing", async () => {
    const store = new MemoryBiometricStore();
    let embedding: number[] | null = new Array(7).fill(0.5);
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding }) },
    });
    const image = syntheticPortraitPng("avery-quinn");
    for (const bad of [new Array(7).fill(0.5), [], null]) {
      embedding = bad;
      await expect(matcher.enroll(image)).rejects.toThrow(/did not find a face/);
    }
  });

  it("OpenCV Zoo enroll refuses an embedding that is all zeros or holds a non-finite or non-numeric entry", async () => {
    let embedding: unknown = null;
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store: new MemoryBiometricStore(),
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: embedding as number[] }) },
    });
    const image = syntheticPortraitPng("avery-quinn");
    const base = new Array(8).fill(0.5);
    for (const bad of [new Array(8).fill(0), [...base.slice(1), "0.5"], [...base.slice(1), null], [...base.slice(1), Number.NaN]]) {
      embedding = bad;
      await expect(matcher.enroll(image)).rejects.toThrow(/did not find a face/);
    }
  });

  it("OpenCV Zoo match ranks by score and applies topK end to end, including a negative or fractional topK", async () => {
    const store = new MemoryBiometricStore();
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: [1, 0] }) },
    });
    await store.put("templates/low", Buffer.from(JSON.stringify({ embedding: [1, 1] })));
    await store.put("templates/high", Buffer.from(JSON.stringify({ embedding: [1, 0.1] })));
    const gallery = [
      { cid: "cid://infinitum/low", templateRef: "templates/low", recordAttributes: {} },
      { cid: "cid://infinitum/high", templateRef: "templates/high", recordAttributes: {} },
    ];
    const run = async (topK: number) => (await matcher.match({ probe: syntheticPortraitPng("avery-quinn"), gallery, topK })).candidates;
    expect((await run(5)).map((candidate) => [candidate.cid, candidate.rank])).toEqual([["cid://infinitum/high", 1], ["cid://infinitum/low", 2]]);
    expect((await run(1.9)).map((candidate) => candidate.cid)).toEqual(["cid://infinitum/high"]);
    expect(await run(-1)).toEqual([]);
  });

  it("OpenCV Zoo match returns each gallery person once even when the gallery repeats them", async () => {
    const store = new MemoryBiometricStore();
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: [1, 0] }) },
    });
    await store.put("templates/a", Buffer.from(JSON.stringify({ embedding: [1, 0.1] })));
    await store.put("templates/b", Buffer.from(JSON.stringify({ embedding: [1, 1] })));
    const a = { cid: "cid://infinitum/a", templateRef: "templates/a", recordAttributes: {} };
    const b = { cid: "cid://infinitum/b", templateRef: "templates/b", recordAttributes: {} };
    const report = await matcher.match({ probe: syntheticPortraitPng("avery-quinn"), gallery: [a, { ...a }, b], topK: 2 });
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual([a.cid, b.cid]);
  });

  it("OpenCV Zoo match skips an all-zero stored template and refuses an all-zero probe embedding", async () => {
    const store = new MemoryBiometricStore();
    let probe: number[] = [1, 0];
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: probe }) },
    });
    await store.put("templates/zero", Buffer.from(JSON.stringify({ embedding: [0, 0] })));
    await store.put("templates/real", Buffer.from(JSON.stringify({ embedding: [1, 0.1] })));
    const request = {
      probe: syntheticPortraitPng("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/zero", templateRef: "templates/zero", recordAttributes: {} },
        { cid: "cid://infinitum/real", templateRef: "templates/real", recordAttributes: {} },
      ],
      topK: 5,
    };
    expect((await matcher.match(request)).candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/real"]);
    probe = [0, 0];
    await expect(matcher.match(request)).rejects.toThrow(/did not find a face/);
    await expect(matcher.enroll(request.probe)).rejects.toThrow(/did not find a face/);
  });

  it("OpenCV Zoo match refuses a non-numeric or non-finite probe embedding and skips stored templates holding one", async () => {
    const store = new MemoryBiometricStore();
    let probe: unknown = [1, 0];
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0.9, embedding: probe as number[] }) },
    });
    await store.put("templates/string", Buffer.from(JSON.stringify({ embedding: [1, "0.1"] })));
    await store.put("templates/null", Buffer.from(JSON.stringify({ embedding: [1, null] })));
    await store.put("templates/real", Buffer.from(JSON.stringify({ embedding: [1, 0.1] })));
    const request = {
      probe: syntheticPortraitPng("avery-quinn"),
      gallery: ["string", "null", "real"].map((name) => ({ cid: `cid://infinitum/${name}`, templateRef: `templates/${name}`, recordAttributes: {} })),
      topK: 5,
    };
    expect((await matcher.match(request)).candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/real"]);
    for (const bad of [[1, "0"], [1, null], [1, Number.NaN], [1, Number.POSITIVE_INFINITY], null]) {
      probe = bad;
      await expect(matcher.match(request)).rejects.toThrow(/did not find a face/);
    }
  });

  it("cosine clamps opposite vectors to 0 and OpenCV Zoo enroll reports the capture quality when the detector score is 0", async () => {
    expect(cosine([1, 0], [-1, 0])).toBe(0);
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store: new MemoryBiometricStore(),
      zooInfer: { infer: async () => ({ faceFound: true, detectorScore: 0, embedding: new Array(8).fill(0.5) }) },
    });
    const enrolled = await matcher.enroll(syntheticPortraitPng("avery-quinn"));
    expect(enrolled.quality).toBeGreaterThan(0);
  });

  it("cosine scores identical vectors 1 and refuses to compare vectors of different dimension", () => {
    expect(cosine([1, 2, 3], [1, 2, 3])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([1, 2, 3], [1, 2])).toBe(0);
    expect(cosine([0, 0], [0, 0])).toBe(0);
    expect(cosine([1, Number.NaN], [1, 1])).toBe(0);
    expect(cosine([1e200, 1e200], [1e200, 1e200])).toBeCloseTo(1, 10);
    expect(cosine([1e-200, 1e-200], [1e-200, 1e-200])).toBeCloseTo(1, 10);
    expect(cosine([Infinity, 1], [1, 1])).toBe(0);
    expect(cosine([1, 1], [1, 0])).toBeCloseTo(Math.SQRT1_2, 10);
    expect(cosine([5e-324, 5e-324], [5e-324, 0])).toBeCloseTo(Math.SQRT1_2, 10);
    expect(cosine([1e300, 1e-300], [1e300, 1e-300])).toBeCloseTo(1, 10);
    expect(cosine([1e300, 1e300], [1e-300, 0])).toBeCloseTo(Math.SQRT1_2, 10);
  });

  it("cosine is symmetric and unchanged by scaling either vector", () => {
    const left = [0.3, -1.2, 4, 0.05];
    const right = [2, 0.4, 3.5, -0.7];
    const base = cosine(left, right);
    expect(base).toBeGreaterThan(0);
    expect(cosine(right, left)).toBeCloseTo(base, 12);
    expect(cosine(left.map((v) => v * 1000), right)).toBeCloseTo(base, 10);
    expect(cosine(left, right.map((v) => v * 1e-6))).toBeCloseTo(base, 10);
  });

  it("readZooResult clamps an out-of-range detector score and treats a non-number as 0", () => {
    const read = (detectorScore: unknown) => readZooResult(JSON.stringify({ faceFound: true, detectorScore, embedding: [1] })).detectorScore;
    expect([read(7), read(-2), read("high"), read(null), read(0.4)]).toEqual([1, 0, 0, 0, 0.4]);
    expect(readZooResult('{"faceFound":"yes"}')).toEqual({ faceFound: false, detectorScore: 0, embedding: null });
  });

  it("readZooResult rejects JSON that is not an object instead of reading it as no face", () => {
    for (const text of ["null", "5", '"x"', "[]", "not json"]) expect(() => readZooResult(text)).toThrow();
  });

  it("topKLimit never lets a negative, fractional or non-finite topK slice off the tail", () => {
    expect([topKLimit(3), topKLimit(2.9), topKLimit(0), topKLimit(-1), topKLimit(Number.NaN), topKLimit(Infinity)]).toEqual([3, 2, 0, 0, 0, 0]);
  });

  it("pythonChildEnv drops secret-bearing variables and keeps the ones Python needs", () => {
    const env = pythonChildEnv({
      PATH: "/bin",
      HOME: "/home/x",
      PYTHONPATH: "/lib",
      DATABASE_URL: "postgres://u:p@h/db",
      PGPASSWORD: "p",
      OPENBAO_TOKEN: "t",
      SEALING_KEY: "k",
      API_KEY: "k",
      DB_PASSWORD: "p",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x", PYTHONPATH: "/lib" });
  });

  it("runs the OpenCV Zoo adapter on synthetic portraits and keeps the embedding sealed", async () => {
    const store = new MemoryBiometricStore();
    let calls = 0;
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store,
      zooInfer: {
        infer: async (image) => {
          calls += 1;
          const text = Buffer.from(image).toString("latin1");
          const id = text.split("eidetic-synthetic-portrait:")[1]?.slice(0, 12) ?? "unknown";
          const embedding = new Array(16).fill(0).map((_, index) => (id.charCodeAt(index % id.length) % 7) / 7);
          return { faceFound: true, detectorScore: 0.84, embedding };
        },
      },
    });
    await expect(matcher.enroll(syntheticFixture("avery-quinn"))).rejects.toThrow(/Public-figure|synthetic portrait/i);
    expect(calls).toBe(0);
    await expect(matcher.enroll(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).rejects.toThrow(/synthetic portrait|Public-figure/i);
    const enrolled = await matcher.enroll(syntheticPortraitPng("avery-quinn"));
    // 32 hex characters from a secure UUID, as the other matchers name templates (it was Math.random).
    expect(enrolled.templateRef).toMatch(/^templates\/[0-9a-f]{12}4[0-9a-f]{19}$/);
    await store.put("templates/damaged-null", Buffer.from("null"));
    const report = await matcher.match({
      probe: syntheticPortraitPng("avery-quinn"),
      gallery: [
        { cid: "cid://infinitum/damaged-null", templateRef: "templates/damaged-null", recordAttributes: {} },
        { cid: "cid://infinitum/fixture-avery-quinn", templateRef: enrolled.templateRef, recordAttributes: {} },
      ],
      topK: 1,
    });
    expect(report.candidates.map((candidate) => candidate.cid)).toEqual(["cid://infinitum/fixture-avery-quinn"]);
    expect(report.model.name).toBe("opencv-zoo-sface");
    expect(report.candidates[0].confidence).toBeGreaterThan(0.99);
    expect(keysOf(report)).not.toContain("embedding");
    const stored = JSON.parse(Buffer.from(await store.get(enrolled.templateRef)).toString("utf8")) as { embedding?: number[] };
    expect(stored.embedding?.length).toBe(16);
    expect(() => createMatcher({ mode: "opencv-zoo", store: new MemoryBiometricStore(), opencvZooModelDir: "/tmp/eidetic-missing-models" })).toThrow(/missing/);
  });
});

describe("OpenCV Zoo synthetic-only gate", () => {
  it("accepts only the exact synthetic portrait bytes, not a photograph carrying the marker", async () => {
    const portrait = syntheticPortraitPng("avery-quinn");
    expect(syntheticPortraitFixtureId(portrait)).toBe("avery-quinn");
    // Every synthetic portrait is recognized, whatever bytes its chunk CRC happens to start with.
    for (let index = 0; index < 500; index += 1) {
      const id = `fixture-${index.toString(36)}-${(index * 7919).toString(36)}`;
      expect(syntheticPortraitFixtureId(syntheticPortraitPng(id))).toBe(id);
    }
    // A JPEG with the marker in a comment, and a real PNG with the marker appended after it.
    const jpegWithComment = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x30]), Buffer.from("eidetic-synthetic-portrait:avery-quinn"), Buffer.alloc(64, 7)]);
    const pngWithTail = Buffer.concat([Buffer.from(syntheticPortraitPng("someone-else")), Buffer.from("eidetic-synthetic-portrait:avery-quinn")]);
    const portraitWithTail = Buffer.concat([Buffer.from(portrait), Buffer.from([0])]);
    for (const image of [jpegWithComment, pngWithTail, portraitWithTail]) expect(syntheticPortraitFixtureId(image)).toBeNull();

    let calls = 0;
    const matcher = createMatcher({
      mode: "opencv-zoo",
      store: new MemoryBiometricStore(),
      zooInfer: { infer: async () => ((calls += 1), { faceFound: true, detectorScore: 0.9, embedding: new Array(16).fill(0.5) }) },
    });
    await expect(matcher.enroll(jpegWithComment)).rejects.toThrow(/synthetic portrait/i);
    await expect(matcher.enroll(pngWithTail)).rejects.toThrow(/synthetic portrait/i);
    expect(calls).toBe(0);
    // A view into a larger buffer is read at its own offset.
    const inside = Buffer.concat([Buffer.alloc(5), Buffer.from(portrait), Buffer.alloc(5)]);
    expect(syntheticPortraitFixtureId(inside.subarray(5, 5 + portrait.length))).toBe("avery-quinn");
  });

  it("rejects, without crashing the process, when the sidecar exits before reading a large image", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "eidetic-zoo-"));
    try {
      writeFileSync(path.join(dir, "face_detection_yunet_2023mar.onnx"), "");
      writeFileSync(path.join(dir, "face_recognition_sface_2021dec.onnx"), "");
      // Node cannot run the Python script: it exits at once without reading stdin, so writing 4 MB hits EPIPE.
      const empty = createHash("sha256").update("").digest("hex");
      const infer = pythonOpenCvZooInference(dir, process.execPath, { yunet: empty, sface: empty });
      await expect(infer.infer(Buffer.alloc(4 * 1024 * 1024, 1))).rejects.toThrow(/OpenCV Zoo inference failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports a 501 when the Python binary cannot be started", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "eidetic-zoo-"));
    try {
      writeFileSync(path.join(dir, "face_detection_yunet_2023mar.onnx"), "");
      writeFileSync(path.join(dir, "face_recognition_sface_2021dec.onnx"), "");
      const empty = createHash("sha256").update("").digest("hex");
      const infer = pythonOpenCvZooInference(dir, path.join(dir, "no-such-python"), { yunet: empty, sface: empty });
      await expect(infer.infer(Buffer.from("x"))).rejects.toMatchObject({ httpStatus: 501, message: expect.stringMatching(/could not start/) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("OpenCV Zoo model files", () => {
  it("refuses model files that are not the pinned weights, before any capture is read", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "eidetic-zoo-pin-"));
    try {
      writeFileSync(path.join(dir, "face_detection_yunet_2023mar.onnx"), "not the pinned detector");
      writeFileSync(path.join(dir, "face_recognition_sface_2021dec.onnx"), "not the pinned recognizer");
      expect(() => createMatcher({ mode: "opencv-zoo", store: new MemoryBiometricStore(), opencvZooModelDir: dir })).toThrow(/yunet.*SHA-256 mismatch/);
      // A matching detector does not let a substituted recognizer through.
      const yunet = createHash("sha256").update("not the pinned detector").digest("hex");
      expect(() => pythonOpenCvZooInference(dir, "python3", { yunet, sface: OPENCV_ZOO_MODEL_SHA256.sface })).toThrow(/sface.*SHA-256 mismatch/);
      const sface = createHash("sha256").update("not the pinned recognizer").digest("hex");
      expect(() => pythonOpenCvZooInference(dir, "python3", { yunet, sface })).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
