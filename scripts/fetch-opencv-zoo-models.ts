// © Infinitum Corporation®. All rights reserved.
// Downloads YuNet (MIT) and SFace (Apache-2.0) ONNX weights from opencv_zoo.
// The files are not committed. See NOTICE for the license caveat on training data.
// The URLs are pinned to one opencv_zoo commit and every file is checked against the SHA-256 in that commit's
// Git LFS pointer, so a changed or substituted model is refused instead of being used for identity matching.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gateCliArgs } from "../apps/api/src/cli-args.js";
import { OPENCV_ZOO_MODEL_SHA256 } from "../packages/matcher/src/opencv-zoo.js";

// The script takes no flags. A mistyped one (say `--dry-run`) must not start a download or create data/models.
gateCliArgs("Usage: pnpm matcher:fetch-models  (downloads the pinned YuNet and SFace ONNX weights into data/models/opencv-zoo; takes no flags)");

const commit = "48b10fa505aeb51fbd127fc60a5c660040e823b7";
const files = [
  {
    name: "face_detection_yunet_2023mar.onnx",
    url: `https://github.com/opencv/opencv_zoo/raw/${commit}/models/face_detection_yunet/face_detection_yunet_2023mar.onnx`,
    sha256: OPENCV_ZOO_MODEL_SHA256.yunet,
    license: "MIT",
  },
  {
    name: "face_recognition_sface_2021dec.onnx",
    url: `https://github.com/opencv/opencv_zoo/raw/${commit}/models/face_recognition_sface/face_recognition_sface_2021dec.onnx`,
    sha256: OPENCV_ZOO_MODEL_SHA256.sface,
    license: "Apache-2.0",
  },
];

const destination = path.resolve(process.cwd(), "data/models/opencv-zoo");
mkdirSync(destination, { recursive: true });

for (const file of files) {
  const response = await fetch(file.url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`Download failed for ${file.name}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== file.sha256) {
    throw new Error(`SHA-256 mismatch for ${file.name}. Refusing to write the file.`);
  }
  writeFileSync(path.join(destination, file.name), bytes);
  console.log(`${file.name} ${bytes.length} bytes ${file.license}`);
}
