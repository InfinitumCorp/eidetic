// © Infinitum Corporation®. All rights reserved.
import { describe, expect, it } from "vitest";
import { createEideticOntology, exportOntology, ingestBatch, verifyExport, type ExportBundle } from "./index.js";

const clock = () => new Date("2026-12-21T00:00:00Z");
const admin = { id: "root", roles: ["admin"] };

function populated() {
  const o = createEideticOntology({ clock });
  ingestBatch(o.engine, {
    actor: { id: "pipe", roles: ["curator"] },
    batch: {
      source: { id: "s1", kind: "upload" },
      document: { id: "d1", title: "Plan", chunks: [{ id: "c1", ordinal: 0, text: "words", entities: [] }] },
      memories: [{ id: "m1", content: "remember words", owner: "u1", chunkIds: ["c1"], tags: [] }],
    },
  });
  return o.engine;
}

describe("ontology export", () => {
  it("exports a manifest with counts and a digest that verifies", () => {
    const engine = populated();
    const res = exportOntology(engine, { actor: admin, now: clock() });
    expect(res.status).toBe("exported");
    const bundle = res.bundle as ExportBundle;
    expect(bundle.manifest).toMatchObject({ format: "eidetic-ontology-export", exportedBy: "root", exportedAt: "2026-12-21T00:00:00.000Z" });
    expect(bundle.manifest.counts.objects).toBe(bundle.snapshot.objects.length);
    expect(bundle.manifest.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyExport(JSON.parse(JSON.stringify(bundle)))).toEqual({ ok: true, errors: [] });
  });

  it("is deterministic for the same state", () => {
    const engine = populated();
    const a = exportOntology(engine, { actor: admin, now: clock() }).bundle!;
    const b = exportOntology(engine, { actor: admin, now: clock() }).bundle!;
    expect(a).toEqual(b);
  });

  it("denies non-admins and missing actors without a bundle", () => {
    const engine = populated();
    for (const roles of [["auditor"], ["curator"], []]) {
      const r = exportOntology(engine, { actor: { id: "u", roles }, now: clock() });
      expect(r.status).toBe("denied");
      expect(r.bundle).toBeUndefined();
    }
    expect(exportOntology(engine, { actor: undefined as never }).status).toBe("denied");
  });

  it("detects tampering, truncation and malformed bundles", () => {
    const engine = populated();
    const bundle = JSON.parse(JSON.stringify(exportOntology(engine, { actor: admin }).bundle)) as ExportBundle;
    const edited = structuredClone(bundle);
    edited.snapshot.objects[0]!.properties = { ...edited.snapshot.objects[0]!.properties, changed: true };
    expect(verifyExport(edited).errors).toEqual(["digest does not match the snapshot"]);
    const cut = structuredClone(bundle);
    cut.snapshot.objects.pop();
    expect(verifyExport(cut).errors).toContain("objects count does not match the manifest");
    expect(verifyExport(null).ok).toBe(false);
    expect(verifyExport({ manifest: bundle.manifest, snapshot: { objects: 1 } }).errors).toEqual(["snapshot is malformed"]);
  });

  it("verifies an empty ontology and flags a changed audit head", () => {
    const empty = createEideticOntology({ clock }).engine;
    const res = exportOntology(empty, { actor: admin, now: clock() });
    expect(res.bundle!.manifest.auditHead === null || typeof res.bundle!.manifest.auditHead === "string").toBe(true);
    expect(verifyExport(JSON.parse(JSON.stringify(res.bundle)))).toEqual({ ok: true, errors: [] });
    const bundle = JSON.parse(JSON.stringify(exportOntology(populated(), { actor: admin }).bundle)) as ExportBundle;
    bundle.manifest.auditHead = "0".repeat(64);
    expect(verifyExport(bundle).errors).toContain("audit head does not match the manifest");
  });
});
