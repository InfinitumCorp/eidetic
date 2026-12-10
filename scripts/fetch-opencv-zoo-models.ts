// © Infinitum Corporation®. All rights reserved.
// Downloads YuNet (MIT) and SFace (Apache-2.0) ONNX weights from opencv_zoo.
// The files are not committed. See NOTICE for the license caveat on training data.
// The URLs are pinned to one opencv_zoo commit and every file is checked against the SHA-256 in that commit's
// Git LFS pointer, so a changed or substituted model is refused instead of being used for identity matching.

import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile, readOpenCvZooModelDir } from "../apps/api/src/env.js";

const commit = "48b10fa505aeb51fbd127fc60a5c660040e823b7";
const files = [
  {
    name: "face_detection_yunet_2023mar.onnx",
    url: `https://github.com/opencv/opencv_zoo/raw/${commit}/models/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
    sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    license: "MIT",
  },
  {
    name: "face_recognition_sface_2021dec.onnx",
    url: `https://github.com/opencv/opencv_zoo/raw/${commit}/models/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
    sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    license: "Apache-2.0",
  },
];

// Where the API looks for them: OPENCV_ZOO_MODEL_DIR (also from .env), else data/models/opencv-zoo.
loadEnvFile();
const destination = readOpenCvZooModelDir(process.env.OPENCV_ZOO_MODEL_DIR);
mkdirSync(destination, { recursive: true });

for (const file of files) {
  const response = await fetch(file.url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Download failed for ${file.name}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== file.sha256) {
    throw new Error(`SHA-256 mismatch for ${file.name}. Refusing to write the file.`);
  }
  // Written beside the target and renamed over it: a full disk or an interrupted run never leaves a truncated model
  // under the name the API loads.
  const temp = path.join(destination, `.${file.name}.partial`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, path.join(destination, file.name));
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  console.log(`${file.name} ${bytes.length} bytes ${file.license}`);
}
