// © Infinitum Corporation®. All rights reserved.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { EideticError, type EvidenceItem } from "@eidetic/contracts";
import type { BiometricStore, EnrollResult, MatchReport, MatchRequest, MatcherAdapter, MatcherModel } from "./index.js";

const PORTRAIT_MARKER = "eidetic-synthetic-portrait:";
const YUNET_FILE = "face_detection_yunet_2023mar.onnx";
const SFACE_FILE = "face_recognition_sface_2021dec.onnx";

/** SHA-256 of the pinned opencv_zoo weights. `pnpm matcher:fetch-models` and the API at start both check against these. */
export const OPENCV_ZOO_MODEL_SHA256 = {
  yunet: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
  sface: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
} as const;

export const OPENCV_ZOO_LICENSE_NOTE =
  "YuNet weights in opencv_zoo/models/face_detection_yunet are published under MIT (Copyright Shiqi Yu). SFace weights in opencv_zoo/models/face_recognition_sface are published under Apache-2.0. Both grants allow commercial use of those files. Training-image provenance is a separate question and is noted in NOTICE. InsightFace weights are not used.";

export interface ZooInferenceResult {
  faceFound: boolean;
  detectorScore: number;
  embedding: number[] | null;
}

export interface ZooInference {
  infer(image: Uint8Array): Promise<ZooInferenceResult>;
}

export function syntheticPortraitPng(fixtureId: string): Uint8Array {
  if (!/^[a-z0-9-]{3,64}$/.test(fixtureId)) {
    throw new EideticError("VALIDATION", "Synthetic portrait ids use lowercase letters, numbers, and hyphens.", 422, false);
  }
  return pngRgb(8, 8, fixtureId);
}

/**
 * The fixture id of an image made by `syntheticPortraitPng`, or null. The image has to be exactly those bytes: a
 * photograph with the marker pasted into a comment or appended at the end is not a synthetic portrait, and is refused
 * unless operator captures are allowed.
 */
export function syntheticPortraitFixtureId(image: Uint8Array): string | null {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  const text = bytes.toString("latin1");
  const at = text.indexOf(PORTRAIT_MARKER);
  if (at < 0) return null;
  // The id is followed directly by the chunk's CRC, whose first bytes can look like id characters, so the run read
  // here may be longer than the id. The id is the prefix that regenerates exactly these bytes.
  const run = (text.slice(at + PORTRAIT_MARKER.length).split(/[^a-z0-9-]/)[0] ?? "").slice(0, 68);
  for (let length = Math.min(run.length, 64); length >= 3; length -= 1) {
    const id = run.slice(0, length);
    if (bytes.equals(syntheticPortraitPng(id))) return id;
  }
  return null;
}

export class OpenCvZooMatcher implements MatcherAdapter {
  readonly model: MatcherModel = { name: "opencv-zoo-sface", version: "2021dec", mode: "opencv-zoo" };

  constructor(
    private readonly options: {
      store: BiometricStore;
      infer: ZooInference;
      allowOperatorCaptures?: boolean;
      ids?: () => string;
    },
  ) {}

  assess(image: Uint8Array) {
    if (!acceptedImage(image, this.options.allowOperatorCaptures === true)) {
      return {
        score: 0,
        accept: false,
        provider: "local-statistical" as const,
        reasons: [
          "OpenCV Zoo accepts a synthetic portrait PNG, or an operator capture when that flag is on. Fixture tokens stay on the mock matcher. Public-figure photographs are refused.",
        ],
      };
    }
    return {
      score: 0.8,
      accept: true,
      provider: "local-statistical" as const,
      reasons: [OPENCV_ZOO_LICENSE_NOTE],
    };
  }

  async enroll(image: Uint8Array): Promise<EnrollResult> {
    const quality = this.assess(image);
    if (!quality.accept) throw new EideticError("CAPTURE_REJECTED", quality.reasons.join(" "), 422, false);
    const inferred = await this.options.infer.infer(image);
    // A non-finite value would be stored as null by JSON.stringify and leave an unmatchable template behind.
    const embedding = inferred.faceFound ? sealedEmbedding({ embedding: inferred.embedding }) : null;
    if (!embedding || embedding.length < 8) {
      throw new EideticError("CAPTURE_REJECTED", "YuNet did not find a face in this synthetic image. The enroll stopped.", 422, false);
    }
    const templateRef = `templates/${(this.options.ids ?? randomId)()}`;
    const payload = {
      v: 2,
      provider: this.model.name,
      fixtureId: syntheticPortraitFixtureId(image),
      embedding,
    };
    await this.options.store.put(templateRef, Buffer.from(JSON.stringify(payload)));
    return { templateRef, quality: inferred.detectorScore || quality.score };
  }

  async match(request: MatchRequest): Promise<MatchReport> {
    const quality = this.assess(request.probe);
    if (!quality.accept) throw new EideticError("CAPTURE_REJECTED", quality.reasons.join(" "), 422, false);
    const inferred = await this.options.infer.infer(request.probe);
    const probeEmbedding = inferred.faceFound ? sealedEmbedding({ embedding: inferred.embedding }) : null;
    if (!probeEmbedding) {
      throw new EideticError("CAPTURE_REJECTED", "YuNet did not find a face in the probe. The match did not continue.", 422, false);
    }
    const scored: Array<{ cid: string; confidence: number; evidence: EvidenceItem[] }> = [];
    const seenCids = new Set<string>();
    for (const member of request.gallery) {
      // One person is one candidate: a repeated gallery entry must not appear twice, or crowd out other people in topK.
      if (seenCids.has(member.cid)) continue;
      let embedding: number[] | null;
      try {
        embedding = sealedEmbedding(JSON.parse(Buffer.from(await this.options.store.get(member.templateRef)).toString("utf8")));
      } catch {
        continue;
      }
      // A missing or damaged template (not an object, no numeric embedding) skips that member instead of failing the match.
      // Embeddings of different sizes come from different models; comparing only their shared prefix would give a false score.
      if (!embedding || embedding.length !== probeEmbedding.length) continue;
      const confidence = round4(cosine(probeEmbedding, embedding));
      seenCids.add(member.cid);
      scored.push({
        cid: member.cid,
        confidence,
        evidence: [
          {
            kind: "template_similarity",
            summary: `SFace cosine ${confidence.toFixed(2)} computed inside the matcher. The embedding stays in the sealed store.`,
            weight: confidence,
          },
        ],
      });
    }
    scored.sort((left, right) => right.confidence - left.confidence);
    return {
      model: this.model,
      quality,
      candidates: scored.slice(0, topKLimit(request.topK)).map((candidate, index) => ({ ...candidate, rank: index + 1 })),
    };
  }

  async purge(templateRef: string): Promise<void> {
    await this.options.store.delete(templateRef);
  }

  holds(templateRef: string): Promise<boolean | null> {
    const store = this.options.store;
    return store.has ? store.has(templateRef) : Promise.resolve(null);
  }
}

export function pythonOpenCvZooInference(
  modelDir: string,
  pythonBinary = "python3",
  sha256: { yunet: string; sface: string } = OPENCV_ZOO_MODEL_SHA256,
): ZooInference {
  const yunet = path.join(modelDir, YUNET_FILE);
  const sface = path.join(modelDir, SFACE_FILE);
  if (!existsSync(yunet) || !existsSync(sface)) {
    throw new EideticError(
      "CAPTURE_REJECTED",
      `OpenCV Zoo models are missing in ${modelDir}. Run pnpm matcher:fetch-models. ${OPENCV_ZOO_LICENSE_NOTE}`,
      501,
      false,
    );
  }
  // A changed, substituted or half-downloaded model would still be used to decide who a face is, so it stops the start.
  assertModelHash(yunet, sha256.yunet);
  assertModelHash(sface, sha256.sface);
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../python/opencv_zoo_infer.py");
  return {
    infer(image: Uint8Array) {
      return runPython(pythonBinary, script, JSON.stringify({
        yunet,
        sface,
        imageBase64: Buffer.from(image).toString("base64"),
      }));
    },
  };
}

function assertModelHash(file: string, expected: string): void {
  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== expected) {
    throw new Error(`OpenCV Zoo model ${file} is not the pinned file (SHA-256 mismatch). Run pnpm matcher:fetch-models.`);
  }
}

// Secrets of the API process (database URL, sealing and signing keys, OpenBao token, ...) that the quality check never
// needs (nor do the OpenCV Zoo models). A crashed or compromised Python dependency should not be able to read them from its environment.
const SECRET_ENV = /SECRET|TOKEN|BEARER|PASSW|CREDENTIAL|PRIVATE|SEALING|_KEY(_|$)|APIKEY|^DATABASE_URL|^PG(PASSWORD|PASSFILE)$/i;

/** The API's environment without the variables that carry secrets; PATH, HOME, PYTHON* and the like are kept. */
export function pythonChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!SECRET_ENV.test(name)) kept[name] = value;
  }
  return kept;
}

/** A hung Python child would hold the search; an endless one would fill memory. Both are cut off. */
const ZOO_TIMEOUT_MS = 30_000;
const ZOO_STDOUT_LIMIT = 1_048_576;

function runPython(pythonBinary: string, script: string, payload: string): Promise<ZooInferenceResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBinary, [script], { stdio: ["pipe", "pipe", "ignore"], env: pythonChildEnv(process.env) });
    let stdout = "";
    let tooLarge = false;
    let settled = false;
    const timer = setTimeout(() => child.kill(), ZOO_TIMEOUT_MS);
    const fail = (error: EideticError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    // setEncoding decodes across chunk boundaries; chunk.toString() would corrupt a multibyte character split between two reads.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > ZOO_STDOUT_LIMIT) {
        tooLarge = true;
        child.kill();
      }
    });
    // Python that exits before reading the image (a missing module) closes the pipe: EPIPE here must not crash the API.
    child.stdin.on("error", () => undefined);
    child.on("error", () => fail(new EideticError("CAPTURE_REJECTED", "Python could not start for the OpenCV Zoo sidecar.", 501, false)));
    child.on("close", (code) => {
      if (settled) return;
      if (tooLarge || code !== 0) {
        fail(new EideticError("CAPTURE_REJECTED", "OpenCV Zoo inference failed.", 502, false));
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        resolve(readZooResult(stdout));
      } catch {
        reject(new EideticError("CAPTURE_REJECTED", "OpenCV Zoo inference returned an unreadable result.", 502, false));
      }
    });
    child.stdin.end(payload);
  });
}

/** Parses the sidecar's JSON. The detector score is the enroll quality, so it is held to [0, 1] and a non-number is 0. */
export function readZooResult(stdout: string): ZooInferenceResult {
  const raw: unknown = JSON.parse(stdout);
  // A bare number, string, array or null is not a sidecar result; reading it as "no face" would hide a broken sidecar.
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("OpenCV Zoo sidecar result is not an object.");
  const parsed = raw as Partial<ZooInferenceResult>;
  const score = typeof parsed.detectorScore === "number" && Number.isFinite(parsed.detectorScore) ? parsed.detectorScore : 0;
  return {
    faceFound: parsed.faceFound === true,
    detectorScore: Math.max(0, Math.min(1, score)),
    embedding: Array.isArray(parsed.embedding) ? parsed.embedding : null,
  };
}

export function assertOpenCvZooModels(modelDir: string): void {
  pythonOpenCvZooInference(modelDir);
}

function acceptedImage(image: Uint8Array, allowOperatorCaptures: boolean): boolean {
  if (Buffer.from(image.subarray(0, 23)).toString("utf8").startsWith("EIDETIC-SYNTHETIC-v1")) return false;
  if (syntheticPortraitFixtureId(image)) return true;
  if (!allowOperatorCaptures) return false;
  return isPng(image) || isJpeg(image);
}

function isPng(image: Uint8Array): boolean {
  return image.length > 8 && image[0] === 0x89 && image[1] === 0x50 && image[2] === 0x4e && image[3] === 0x47;
}

function isJpeg(image: Uint8Array): boolean {
  return image.length > 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
}

/** The embedding of a stored template: a non-empty list of finite numbers with at least one non-zero, or null for anything else. */
export function sealedEmbedding(stored: unknown): number[] | null {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const embedding = (stored as { embedding?: unknown }).embedding;
  if (!Array.isArray(embedding) || embedding.length === 0) return null;
  // every() skips holes in a sparse array, so walk the indices instead.
  for (let index = 0; index < embedding.length; index += 1) {
    const value: unknown = embedding[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
  }
  // An all-zero vector has no direction: cosine scores it 0 against everything, so it would be an unmatchable template.
  return embedding.some((value) => value !== 0) ? (embedding as number[]) : null;
}

/** A negative topK would make slice() drop the tail instead of limiting the list; NaN or a fraction must not either. */
export function topKLimit(topK: number): number {
  return Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 0;
}

/** Cosine similarity clamped to [0, 1]. Vectors of different dimension come from different models and never match. */
export function cosine(left: number[], right: number[]): number {
  if (left.length !== right.length) return 0;
  const length = left.length;
  // Cosine ignores each vector's magnitude, so normalise each by its own largest component: squaring cannot overflow
  // (1e200) or underflow (1e-200), and a tiny vector compared with a huge one is not flushed to zero.
  let leftScale = 0;
  let rightScale = 0;
  for (let index = 0; index < length; index += 1) {
    leftScale = Math.max(leftScale, Math.abs(left[index]));
    rightScale = Math.max(rightScale, Math.abs(right[index]));
  }
  if (!Number.isFinite(leftScale) || !Number.isFinite(rightScale) || leftScale === 0 || rightScale === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] / leftScale;
    const b = right[index] / rightScale;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  const denom = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  if (!denom) return 0;
  const similarity = dot / denom;
  // A non-finite component or an overflowed norm gives NaN, which Math.min/max would pass through as a score.
  if (!Number.isFinite(similarity)) return 0;
  return Math.max(0, Math.min(1, similarity));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** A template ref nobody can guess or repeat: a repeat would overwrite another person's template. */
function randomId(): string {
  return randomUUID().replace(/-/g, "");
}

function pngRgb(width: number, height: number, fixtureId: string): Uint8Array {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const pixel = row + 1 + x * 3;
      raw[pixel] = (x * 30 + fixtureId.charCodeAt(0)) % 255;
      raw[pixel + 1] = (y * 20 + fixtureId.charCodeAt(1)) % 255;
      raw[pixel + 2] = 180;
    }
  }
  const compressed = deflateSync(raw);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const text = Buffer.from(`Comment\0${PORTRAIT_MARKER}${fixtureId}`, "latin1");
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("tEXt", text),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const value of buffer) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
