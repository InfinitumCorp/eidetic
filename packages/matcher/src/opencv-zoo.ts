// © Infinitum Corporation®. All rights reserved.

import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { EideticError, type EvidenceItem } from "@eidetic/contracts";
import type { BiometricStore, EnrollResult, MatchReport, MatchRequest, MatcherAdapter, MatcherModel } from "./index.js";

const PORTRAIT_MARKER = "eidetic-synthetic-portrait:";
const YUNET_FILE = "face_detection_yunet_2023mar.onnx";
const SFACE_FILE = "face_recognition_sface_2021dec.onnx";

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
    if (!inferred.faceFound || !usableEmbedding(inferred.embedding)) {
      throw new EideticError("CAPTURE_REJECTED", "YuNet did not find a face in this synthetic image. The enroll stopped.", 422, false);
    }
    const templateRef = `templates/${(this.options.ids ?? randomId)()}`;
    const payload = {
      v: 2,
      provider: this.model.name,
      fixtureId: syntheticPortraitFixtureId(image),
      embedding: inferred.embedding,
    };
    await this.options.store.put(templateRef, Buffer.from(JSON.stringify(payload)));
    // The template's stored quality: YuNet's score when it is one (0 to 1), else the local score. A faulty sidecar's
    // 7 or -1 was stored as the template quality before.
    const detector = inferred.detectorScore;
    const usable = typeof detector === "number" && detector > 0 && detector <= 1;
    return { templateRef, quality: usable ? detector : quality.score };
  }

  async match(request: MatchRequest): Promise<MatchReport> {
    const quality = this.assess(request.probe);
    if (!quality.accept) throw new EideticError("CAPTURE_REJECTED", quality.reasons.join(" "), 422, false);
    const inferred = await this.options.infer.infer(request.probe);
    // The probe embedding is held to the enroll rule: a list of at least 8 finite numbers. A short or non-numeric one
    // (a faulty sidecar) used to score every member NaN, which sorted at random and reached the report as null.
    if (!inferred.faceFound || !usableEmbedding(inferred.embedding)) {
      throw new EideticError("CAPTURE_REJECTED", "YuNet did not find a face in the probe. The match did not continue.", 422, false);
    }
    const scored: Array<{ cid: string; confidence: number; evidence: EvidenceItem[] }> = [];
    for (const member of request.gallery) {
      let embedding: number[] | null;
      try {
        embedding = sealedEmbedding(JSON.parse(Buffer.from(await this.options.store.get(member.templateRef)).toString("utf8")));
      } catch {
        continue;
      }
      // A missing or damaged template (not an object, no numeric embedding) skips that member instead of failing the match.
      if (!embedding) continue;
      // A template from another model (a different embedding size) is not comparable: cosine over the shorter prefix
      // would score unrelated vectors, up to 1.0. It is skipped like a damaged template.
      if (embedding.length !== inferred.embedding.length) continue;
      const confidence = round4(cosine(inferred.embedding, embedding));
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
      candidates: scored.slice(0, request.topK).map((candidate, index) => ({ ...candidate, rank: index + 1 })),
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

export function pythonOpenCvZooInference(modelDir: string, pythonBinary = "python3"): ZooInference {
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

// Secrets of the API process (database URL, sealing and signing keys, OpenBao token, ...) that the quality check never
// needs (nor do the OpenCV Zoo models). A crashed or compromised Python dependency should not be able to read them from its environment.
const SECRET_ENV = /SECRET|TOKEN|BEARER|PASSW|CREDENTIAL|PRIVATE|SEALING|_KEY(_|$)|APIKEY|^DATABASE_URL|^PG(PASSWORD|PASSFILE)$/i;

const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#@\s]*:[^/?#@\s]*@/i;

/** The API's environment without the variables that carry secrets; PATH, HOME, PYTHON* and the like are kept. */
export function pythonChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    // A connection string with a password in it (REDIS_URL=redis://user:pass@host) is a secret whatever it is called.
    if (!SECRET_ENV.test(name) && !URL_WITH_PASSWORD.test(value ?? "")) kept[name] = value;
  }
  return kept;
}

/** A hung Python child would hold the search; an endless one would fill memory. Both are cut off. */
const ZOO_TIMEOUT_MS = 30_000;
const ZOO_STDOUT_LIMIT = 1_048_576;

/**
 * Each Python child imports OpenCV (and MediaPipe), hundreds of MB, for one capture. Without a cap, a burst of
 * enrollments or searches started one interpreter each and could run the API host out of memory. At most this many
 * run at once; the rest wait in order. A slot is freed when the child exits, not when the request is answered, so a
 * timed-out child still in its kill grace keeps its slot.
 */
export const PYTHON_CHILD_LIMIT = 4;
let pythonRunning = 0;
const pythonWaiting: Array<() => void> = [];

/** Waits for a free Python slot. Returns the release function; calling it more than once frees one slot only. */
export function acquirePythonSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = () => {
      pythonRunning += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        pythonRunning -= 1;
        pythonWaiting.shift()?.();
      });
    };
    if (pythonRunning < PYTHON_CHILD_LIMIT) grant();
    else pythonWaiting.push(grant);
  });
}

/** Python children running and waiting now. For tests. */
export function pythonSlotUsage(): { running: number; waiting: number } {
  return { running: pythonRunning, waiting: pythonWaiting.length };
}

/** SIGTERM now, SIGKILL after a short grace if the child has not exited (a timer that does not keep the process alive). */
export function stopChild(child: ChildProcess, graceMs = 2_000): void {
  child.kill();
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, graceMs);
  force.unref();
}

export async function runPython(pythonBinary: string, script: string, payload: string, timeoutMs = ZOO_TIMEOUT_MS): Promise<ZooInferenceResult> {
  const release = await acquirePythonSlot();
  return new Promise((resolve, reject) => {
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(pythonBinary, [script], { stdio: ["pipe", "pipe", "ignore"], env: pythonChildEnv(process.env) });
    } catch {
      release();
      reject(new EideticError("CAPTURE_REJECTED", "Python could not start for the OpenCV Zoo sidecar.", 501, false));
      return;
    }
    // The slot is held until the process is gone ("close"), or it never started ("error").
    child.on("close", release);
    child.on("error", release);
    let stdout = "";
    let tooLarge = false;
    let settled = false;
    const fail = (error: EideticError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    // Answered at once, child force-killed after a grace: Python hung in native code may ignore SIGTERM and never close.
    const timer = setTimeout(() => {
      stopChild(child);
      fail(new EideticError("CAPTURE_REJECTED", "OpenCV Zoo inference took too long and was stopped.", 502, false));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > ZOO_STDOUT_LIMIT && !tooLarge) {
        tooLarge = true;
        stopChild(child);
        fail(new EideticError("CAPTURE_REJECTED", "OpenCV Zoo inference failed.", 502, false));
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
        const parsed = JSON.parse(stdout) as ZooInferenceResult;
        resolve({
          faceFound: parsed.faceFound === true,
          detectorScore: typeof parsed.detectorScore === "number" ? parsed.detectorScore : 0,
          embedding: Array.isArray(parsed.embedding) ? parsed.embedding : null,
        });
      } catch {
        reject(new EideticError("CAPTURE_REJECTED", "OpenCV Zoo inference returned an unreadable result.", 502, false));
      }
    });
    child.stdin.end(payload);
  });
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

/** An embedding the matcher can score: at least 8 finite numbers. */
function usableEmbedding(embedding: unknown): embedding is number[] {
  return Array.isArray(embedding) && embedding.length >= 8 && embedding.every((value) => typeof value === "number" && Number.isFinite(value));
}

/** The embedding of a stored template: a non-empty list of finite numbers, or null for anything else. */
export function sealedEmbedding(stored: unknown): number[] | null {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const embedding = (stored as { embedding?: unknown }).embedding;
  if (!Array.isArray(embedding) || embedding.length === 0) return null;
  return embedding.every((value) => typeof value === "number" && Number.isFinite(value)) ? (embedding as number[]) : null;
}

function cosine(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  const denom = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
  if (!denom) return 0;
  return Math.max(0, Math.min(1, dot / denom));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function randomId(): string {
  // Unguessable and collision-free: the store overwrites an existing key without a word.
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
