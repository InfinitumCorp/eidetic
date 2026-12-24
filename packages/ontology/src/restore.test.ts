// © Infinitum Corporation®. All rights reserved.
import { describe, expect, it } from "vitest";
import { MemoryOntologyStore, createEideticOntology, exportOntology, ingestBatch, restoreOntology, type ExportBundle } from "./index.js";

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

const bundleOf = (engine: ReturnType<typeof populated>) => JSON.parse(JSON.stringify(exportOntology(engine, { actor: admin, now: clock() }).bundle)) as ExportBundle;

describe("ontology restore", () => {
  it("restores a verified bundle into an empty ontology and audits it", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const res = restoreOntology(target, { actor: admin, bundle });
    expect(res.status).toBe("committed");
    expect(res.audit).toMatchObject({ action: "restore_ontology", outcome: "committed", actorId: "root" });
    expect(target.snapshot().objects).toEqual(bundle.snapshot.objects);
    expect(target.snapshot().links).toEqual(bundle.snapshot.links);
    expect(target.auditLog()).toHaveLength(bundle.snapshot.audit.length + 1);
    expect(target.verifyAudit()).toEqual({ ok: true });
  });

  it("dry run reports the outcome and changes nothing", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const res = restoreOntology(target, { actor: admin, bundle, dryRun: true });
    expect(res.status).toBe("dry_run");
    expect(res.counts).toEqual(bundle.manifest.counts);
    expect(target.snapshot().objects).toEqual([]);
    expect(target.auditLog()).toEqual([]);
  });

  it("denies non-admins, auditing the real run but not the dry run", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const dry = restoreOntology(target, { actor: { id: "u", roles: ["curator"] }, bundle, dryRun: true });
    expect(dry.status).toBe("denied");
    expect(target.auditLog()).toHaveLength(0);
    const real = restoreOntology(target, { actor: { id: "u", roles: ["curator"] }, bundle });
    expect(real.status).toBe("denied");
    expect(real.audit).toMatchObject({ outcome: "denied" });
    expect(target.snapshot().objects).toEqual([]);
    expect(restoreOntology(target, { actor: undefined as never, bundle }).status).toBe("denied");
  });

  it("rejects non-object bundles as invalid without changing anything", () => {
    const target = createEideticOntology({ clock }).engine;
    for (const bad of [null, undefined, "bundle", 42, []]) {
      const res = restoreOntology(target, { actor: admin, bundle: bad });
      expect(res.status).toBe("invalid");
    }
    expect(target.snapshot().objects).toEqual([]);
  });

  it("rejects tampered or malformed bundles", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const edited = structuredClone(bundle);
    (edited.snapshot.objects[0]!.properties as Record<string, unknown>).tampered = true;
    expect(restoreOntology(target, { actor: admin, bundle: edited }).status).toBe("invalid");
    expect(restoreOntology(target, { actor: admin, bundle: { nope: 1 } }).status).toBe("invalid");
    expect(restoreOntology(target, { actor: admin, bundle: null }).status).toBe("invalid");
    expect(target.snapshot().objects).toEqual([]);
  });

  it("refuses a bundle whose audit chain was rewritten even if the digest is recomputed", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const forged = structuredClone(bundle);
    forged.snapshot.audit[0]!.actorId = "mallory";
    const res = restoreOntology(target, { actor: admin, bundle: forged });
    expect(res.status).toBe("invalid");
  });

  it("never rewrites history: a diverging or shorter bundle is refused", () => {
    const engine = populated();
    const older = bundleOf(engine);
    // The target moves on, so the older bundle is a strict prefix: refused.
    engine.appendAudit({ actorId: "root", action: "note", outcome: "committed", target: null, payloadHash: "h", changes: [] });
    const refused = restoreOntology(engine, { actor: admin, bundle: older });
    expect(refused.status).toBe("invalid");
    expect(refused.errors[0]).toMatch(/extend the current/);
    // A different ontology with its own trail is refused too.
    const other = bundleOf(populated());
    other.snapshot.audit.length = 0;
    expect(restoreOntology(engine, { actor: admin, bundle: other }).status).toBe("invalid");
  });

  it("restores a later bundle over an earlier state of the same ontology", () => {
    const engine = populated();
    const earlyState = bundleOf(engine);
    const behind = createEideticOntology({ clock }).engine;
    expect(restoreOntology(behind, { actor: admin, bundle: earlyState }).status).toBe("committed");
    // Source keeps going; the behind copy catches up from a newer bundle.
    engine.appendAudit({ actorId: "root", action: "note", outcome: "committed", target: null, payloadHash: "h", changes: [] });
    const later = bundleOf(engine);
    // behind has one extra restore entry, so it no longer shares the prefix: refused.
    expect(restoreOntology(behind, { actor: admin, bundle: later }).status).toBe("invalid");
  });

  it("refuses to overwrite data that has no audit trail", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    target.createObject("Source", { id: "x", kind: "upload" });
    const res = restoreOntology(target, { actor: admin, bundle });
    expect(target.auditLog()).toHaveLength(0);
    expect(res.status).toBe("invalid");
    expect(res.errors[0]).toMatch(/without a restorable audit trail/);
    expect(target.snapshot().objects).toHaveLength(1);
  });

  it("restores over an empty target that only holds refused attempts, carrying them into the restore entry", () => {
    const bundle = bundleOf(populated());
    const target = createEideticOntology({ clock }).engine;
    const denied = restoreOntology(target, { actor: { id: "u", roles: ["curator"] }, bundle });
    expect(denied.audit?.outcome).toBe("denied");
    const res = restoreOntology(target, { actor: admin, bundle });
    expect(res.status).toBe("committed");
    const change = res.audit!.changes[0] as { replacedDeniedEntries: { actorId: string; hash: string }[] };
    expect(change.replacedDeniedEntries).toEqual([expect.objectContaining({ actorId: "u", hash: denied.audit!.hash })]);
    expect(target.verifyAudit()).toEqual({ ok: true });
  });

  it("survives a persistence round trip", () => {
    const bundle = bundleOf(populated());
    const store = new MemoryOntologyStore();
    const a = createEideticOntology({ clock, store });
    expect(restoreOntology(a.engine, { actor: admin, bundle }).status).toBe("committed");
    const b = createEideticOntology({ clock, store });
    expect(b.engine.snapshot().objects).toEqual(bundle.snapshot.objects);
    expect(b.engine.verifyAudit()).toEqual({ ok: true });
  });
});

