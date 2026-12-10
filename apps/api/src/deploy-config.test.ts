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

  it("hands the compose stack every Cumulus ID setting .env.example offers", () => {
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const offered = [...example.matchAll(/^(?:#\s*)?((?:VITE_)?CID_[A-Z_]+)=/gm)].map((match) => match[1]);
    expect(offered.length).toBeGreaterThan(4);
    // A setting compose does not pass through is silently ignored: that person gets no role, or no mirror.
    for (const name of offered) expect(compose).toContain(`\${${name}:-`);
  });

  it("caps decoded image size before OpenCV decodes a capture", () => {
    for (const script of ["opencv_zoo_infer.py", "opencv_mediapipe_quality.py"]) {
      const text = readFileSync(resolve(root, "packages/matcher/python", script), "utf8");
      const cap = text.indexOf("OPENCV_IO_MAX_IMAGE_PIXELS");
      expect(cap).toBeGreaterThan(-1);
      expect(cap).toBeLessThan(text.indexOf("import cv2"));
    }
  });
});
