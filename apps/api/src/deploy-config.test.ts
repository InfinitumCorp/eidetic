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

  it("keeps the compose database in a named volume, like the templates and keys it refers to", () => {
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const db = compose.slice(compose.indexOf("\n  db:\n"), compose.indexOf("\n  api:\n"));
    // Postgres 17 and older keep their data here; 18 moved it, so an image upgrade must move the mount too.
    expect(db).toMatch(/image: postgres:1[0-7]\b/);
    expect(db).toMatch(/^\s+- pgdata:\/var\/lib\/postgresql\/data$/m);
    expect(compose.slice(compose.indexOf("\nvolumes:\n"))).toMatch(/^ {2}pgdata:$/m);
  });

  it("hands the compose stack every Cumulus ID setting .env.example offers", () => {
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const offered = [...example.matchAll(/^(?:#\s*)?((?:VITE_)?CID_[A-Z_]+)=/gm)].map((match) => match[1]);
    expect(offered.length).toBeGreaterThan(4);
    // A setting compose does not pass through is silently ignored: that person gets no role, or no mirror.
    for (const name of offered) expect(compose).toContain(`\${${name}:-`);
  });

  it("hands the compose api every other setting .env.example offers, or says why not", () => {
    const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");
    const example = readFileSync(resolve(root, ".env.example"), "utf8");
    const offered = new Set([...example.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]));
    // The demo stack fixes these itself, or needs files and services the api image does not carry.
    const notPassed = new Set([
      ...["PORT", "API_BIND_ADDRESS", "DATABASE_URL", "BIOMETRIC_STORE_PATH", "MATCHER_MODE", "MIL_ENABLED", "DEMO_MODE"],
      ...["CAPTURE_PROVIDER", "GEO_DATA_DIR", "GEO_SETTINGS_PATH", "OPENCV_ZOO_MODEL_DIR", "EIDETIC_ALLOW_OPERATOR_CAPTURES"],
      ...["INSIGHTFACE_LICENSE_ACCEPTED", "INSIGHTFACE_URL", "OPENCV_MEDIAPIPE_MODEL_PATH", "OPENCV_MEDIAPIPE_PYTHON", "OPENCV_MEDIAPIPE_URL"],
      // The demo audit key is a file in the apidata volume.
      ...["AUDIT_SIGNER", "AUDIT_ED25519_KEY_PATH", "OPENBAO_ADDR", "OPENBAO_TOKEN", "OPENBAO_TRANSIT_KEY"],
      // Desk build settings, not read by the api.
      ...["VITE_CID_ISSUER", "VITE_EIDETIC_DEV_BEARER", "VITE_AMPLITUDE_API_KEY"],
    ]);
    const missing = [...offered].filter((name) => !notPassed.has(name) && !new RegExp(`^\\s+${name}: `, "m").test(compose));
    expect(missing).toEqual([]);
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
