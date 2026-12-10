import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../..");

describe("demo stack and helper hardening", () => {
  it("binds every published docker compose port to loopback", () => {
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const published = [...compose.matchAll(/^\s*-\s*"([^"]+:\d+)"\s*$/gm)].map((match) => match[1]);
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port.startsWith("127.0.0.1:")).toBe(true);
  });

  it("caps decoded image size before OpenCV decodes a capture", () => {
    for (const script of ["opencv_zoo_infer.py", "opencv_mediapipe_quality.py"]) {
      const text = readFileSync(resolve(root, "packages/matcher/python", script), "utf8");
      const cap = text.indexOf("OPENCV_IO_MAX_IMAGE_PIXELS");
      expect(cap).toBeGreaterThan(-1);
      expect(cap).toBeLessThan(text.indexOf("import cv2"));
    }
  });

  it("keeps local .env files, keys and node_modules out of images in every directory", () => {
    const ignored = readFileSync(resolve(root, ".dockerignore"), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    // Root-only patterns (".env") would let apps/api/.env, which the API loads at start, into the API image.
    for (const pattern of ["**/.env", "**/.env.local", "**/.env.*.local", "**/node_modules", "**/*.pem", "**/*.key"]) {
      expect(ignored).toContain(pattern);
    }
  });
});
