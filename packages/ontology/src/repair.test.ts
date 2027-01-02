// © Infinitum Corporation®. All rights reserved.
import { describe, expect, it } from "vitest";
import { canRepair, checkIntegrity, emptySnapshot, MemoryOntologyStore, OntologyEngine, OntologyRegistry, planRepair, repairOntology, type OntologySnapshot } from "./index.js";

const clock = () => new Date("2026-12-21T00:00:00Z");
const at = "2026-12-21T00:00:00.000Z";

function registry(): OntologyRegistry {
  const r = new OntologyRegistry(clock);
  r.registerObjectType({ name: "Doc", primaryKey: "id", properties: { id: { type: "string", required: true }, title: { type: "string", required: true } } });
  r.registerObjectType({ name: "Person", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  r.registerLinkType({ name: "authored_by", sourceType: "Doc", targetType: "Person", cardinality: "many-to-one" });
  return r;
}

const obj = (type: string, id: string, properties: Record<string, unknown>) => ({ type, id, properties, createdAt: at, updatedAt: at, revision: 1 });
const link = (linkType: string, source: string, target: string) => ({ id: `${linkType}|${source}|${target}`, linkType, source, target, createdAt: at });

function loaded(snap: Partial<OntologySnapshot>): { engine: OntologyEngine; store: MemoryOntologyStore } {
  const store = new MemoryOntologyStore();
  store.save({ ...emptySnapshot(), ...snap });
  return { engine: new OntologyEngine(registry(), { store, clock }), store };
}

const admin = { id: "a1", roles: ["admin"] };
const curator = { id: "c1", roles: ["curator"] };

describe("ontology repair", () => {
  it("plans removal of dangling links and links with an unregistered type, and nothing else", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [
        link("authored_by", "Doc:d1", "Person:p1"), // fine
        link("authored_by", "Doc:d1", "Person:p404"), // dangling target
        link("authored_by", "Doc:d404", "Person:p1"), // dangling source
        link("cites", "Doc:d1", "Person:p1"), // link type not registered
        link("authored_by", "Person:p1", "Doc:d1"), // wrong end types: manual
      ],
    });
    const plan = planRepair(engine);
    expect(plan.steps.map((s) => s.linkId)).toEqual([
      "authored_by|Doc:d1|Person:p404",
      "authored_by|Doc:d404|Person:p1",
      "cites|Doc:d1|Person:p1",
    ]);
    expect(plan.steps.find((s) => s.linkId === "cites|Doc:d1|Person:p1")).toMatchObject({ op: "unlink", issue: "link_unknown_type" });
    expect(plan.steps.find((s) => s.linkId === "authored_by|Doc:d404|Person:p1")).toMatchObject({ op: "unlink", issue: "link_dangling" });
    // Manual: the wrong-end link (reported once per mismatched end) and the cardinality breach it causes.
    expect(plan.counts).toEqual({ steps: 3, lineageSteps: 0, manual: 3 });
    expect(plan.manual.map((i) => i.kind).sort()).toEqual(["link_cardinality", "link_type_mismatch", "link_type_mismatch"]);
  });

  it("reports a clean ontology as a plan with no steps", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1")],
    });
    expect(planRepair(engine)).toEqual({ steps: [], lineageSteps: [], manual: [], counts: { steps: 0, lineageSteps: 0, manual: 0 } });
  });

  it("keeps non-repairable problems for a human: schema drift, key mismatch and a broken audit chain", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1" }), obj("Doc", "d2", { id: "other", title: "B" })],
    });
    const plan = planRepair(engine);
    expect(plan.steps).toEqual([]);
    expect(plan.manual.map((i) => i.kind).sort()).toEqual(["object_key_mismatch", "object_schema"]);
  });

  it("a dry run returns the plan without changing the snapshot or appending an audit entry", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d1")],
    });
    const before = JSON.stringify(store.load());
    const res = repairOntology(engine, { actor: admin, dryRun: true });
    expect(res.status).toBe("dry_run");
    expect(res.errors).toEqual([]);
    expect(res.steps.map((s) => s.linkId)).toEqual(["cites|Doc:d1|Doc:d1"]);
    expect(res.audit).toBeUndefined();
    expect(JSON.stringify(store.load())).toBe(before);
    expect(checkIntegrity(engine).ok).toBe(false);
  });

  it("commits the repair, persists it and records a hash-chained audit entry", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    const res = repairOntology(engine, { actor: admin });
    expect(res.status).toBe("committed");
    expect(res.steps.map((s) => s.linkId)).toEqual(["authored_by|Doc:d1|Person:p404"]);
    expect(res.audit).toMatchObject({ seq: 1, actorId: "a1", action: "repair_ontology", outcome: "committed", target: null });
    expect(res.audit?.changes).toEqual([{ op: "unlink", linkId: "authored_by|Doc:d1|Person:p404", linkType: "authored_by", source: "Doc:d1", target: "Person:p404" }]);
    expect(engine.verifyAudit()).toEqual({ ok: true });
    // The good link survives; the dangling one is gone from the persisted snapshot too.
    expect(engine.snapshot().links.map((l) => l.id)).toEqual(["authored_by|Doc:d1|Person:p1"]);
    expect(store.load().links.map((l) => l.id)).toEqual(["authored_by|Doc:d1|Person:p1"]);
    expect(checkIntegrity(engine).ok).toBe(true);
  });

  it("is idempotent: a second run finds nothing to repair and appends no change", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d1")],
    });
    repairOntology(engine, { actor: admin });
    const again = repairOntology(engine, { actor: admin });
    expect(again.status).toBe("committed");
    expect(again.steps).toEqual([]);
    expect(again.audit?.changes).toEqual([]);
    expect(engine.snapshot().links).toEqual([]);
  });

  it("denies non-admins and audits the denial, without changing anything", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d1")],
    });
    const before = JSON.stringify(store.load().links);
    const res = repairOntology(engine, { actor: curator });
    expect(res.status).toBe("denied");
    expect(res.steps).toEqual([]);
    expect(res.errors).toEqual(["only admins can repair the ontology"]);
    expect(res.audit).toMatchObject({ seq: 1, actorId: "c1", action: "repair_ontology", outcome: "denied", target: null, changes: [] });
    expect(JSON.stringify(store.load().links)).toBe(before);
    // A denied dry run is not audited.
    const dry = repairOntology(engine, { actor: curator, dryRun: true });
    expect(dry.status).toBe("denied");
    expect(dry.audit).toBeUndefined();
    expect(engine.auditLog()).toHaveLength(1);
  });

  it("refuses an actor without a role list", () => {
    const { engine } = loaded({});
    expect(repairOntology(engine, { actor: { id: "", roles: [] } }).status).toBe("denied");
    expect(repairOntology(engine, { actor: undefined as never }).status).toBe("denied");
    expect(engine.auditLog()).toHaveLength(0);
  });

  it("pruneLinks skips unknown ids and does not rewrite the store when nothing matched", () => {
    const { engine, store } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })] });
    expect(engine.pruneLinks(["nope|Doc:d1|Doc:d1"])).toEqual([]);
    expect(store.load().links).toEqual([]);
    expect(engine.auditLog()).toEqual([]);
  });
});

describe("ontology repair: dangling lineage", () => {
  it("plans, dry-runs and prunes lineage edges that point at missing objects", () => {
    const { engine } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })] });
    engine.lineage.addEdge("source:x", "Doc:d1", "ingest");
    engine.lineage.addEdge("source:x", "Doc:d404", "ingest");
    const plan = planRepair(engine);
    expect(plan.lineageSteps.map((s) => s.subject)).toEqual(["source:x -> Doc:d404"]);
    expect(plan.manual).toEqual([]);
    expect(plan.counts).toEqual({ steps: 0, lineageSteps: 1, manual: 0 });
    const dry = repairOntology(engine, { actor: admin, dryRun: true });
    expect(dry.status).toBe("dry_run");
    expect(engine.lineage.all()).toHaveLength(2);
    const done = repairOntology(engine, { actor: admin });
    expect(done.status).toBe("committed");
    expect(engine.lineage.all().map((e) => e.to)).toEqual(["Doc:d1"]);
    expect(done.audit?.changes).toEqual([{ op: "unlink_lineage", from: "source:x", to: "Doc:d404", transformation: "ingest" }]);
    expect(checkIntegrity(engine).issues.filter((i) => i.kind === "lineage_dangling_object")).toEqual([]);
  });

  it("is idempotent: a second repair finds nothing to do", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    const first = repairOntology(engine, { actor: admin });
    expect(first.status).toBe("committed");
    expect(first.steps).toHaveLength(1);
    const second = repairOntology(engine, { actor: admin, dryRun: true });
    expect(second.steps).toEqual([]);
    expect(second.lineageSteps).toEqual([]);
    expect(planRepair(engine).counts).toEqual({ steps: 0, lineageSteps: 0, manual: 0 });
  });

  it("committing on a clean ontology audits an empty change set and leaves data untouched", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1")],
    });
    const r = repairOntology(engine, { actor: admin });
    expect(r.status).toBe("committed");
    expect(r.audit?.changes).toEqual([]);
    expect(store.load().links).toHaveLength(1);
    expect(engine.auditLog()).toHaveLength(1);
  });

  it("denies a non-admin dry run without auditing or changing anything", () => {
    const { engine } = loaded({});
    const before = engine.snapshot();
    const res = repairOntology(engine, { actor: { id: "u", roles: ["curator"] }, dryRun: true });
    expect(res.status).toBe("denied");
    expect(res.audit).toBeUndefined();
    expect(res.steps).toEqual([]);
    expect(engine.snapshot()).toEqual(before);
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });

  it("canRepair is true only for actors holding the admin role", () => {
    expect(canRepair(admin)).toBe(true);
    expect(canRepair({ id: "x", roles: ["admin", "curator"] })).toBe(true);
    expect(canRepair(curator)).toBe(false);
    expect(canRepair({ id: "x", roles: [] })).toBe(false);
    expect(canRepair({ id: "x" } as never)).toBe(false);
  });

  it("planRepair is read-only and returns the same plan on repeated calls", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d1"), link("authored_by", "Doc:d1", "Person:p9")],
    });
    const before = JSON.stringify(engine.snapshot());
    const first = planRepair(engine);
    expect(planRepair(engine)).toEqual(first);
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });

  it("plans a single step for a link that is both an unregistered type and dangling", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Person:p404")],
    });
    const plan = planRepair(engine);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({ op: "unlink", linkId: "cites|Doc:d1|Person:p404" });
    expect(plan.counts.steps).toBe(1);
  });

  it("denies a repair without an authenticated actor and does not audit or change anything", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d1")],
    });
    const before = JSON.stringify(engine.snapshot());
    for (const actor of [undefined, { id: "", roles: ["admin"] }, { id: "a1" }] as never[]) {
      const res = repairOntology(engine, { actor });
      expect(res.status).toBe("denied");
      expect(res.errors).toEqual(["an authenticated actor is required"]);
      expect(res.audit).toBeUndefined();
    }
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });

  it("persists a committed repair so a fresh engine on the same store sees a clean ontology", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    expect(repairOntology(engine, { actor: admin }).status).toBe("committed");
    const fresh = new OntologyEngine(registry(), { store, clock });
    expect(planRepair(fresh).counts).toEqual({ steps: 0, lineageSteps: 0, manual: 0 });
    expect(checkIntegrity(fresh).ok).toBe(true);
  });

  it("a commit with mixed issues prunes only the safe links and leaves manual ones in place", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [
        link("authored_by", "Doc:d1", "Person:p404"),
        link("authored_by", "Person:p1", "Doc:d1"), // wrong end types: manual
      ],
    });
    const res = repairOntology(engine, { actor: admin });
    expect(res.status).toBe("committed");
    expect(res.steps.map((s) => s.linkId)).toEqual(["authored_by|Doc:d1|Person:p404"]);
    expect(engine.snapshot().links.map((l) => l.id)).toEqual(["authored_by|Person:p1|Doc:d1"]);
    expect(planRepair(engine).steps).toEqual([]);
    expect(planRepair(engine).manual.length).toBeGreaterThan(0);
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });

  it("is idempotent: a second commit finds no steps and leaves the ontology unchanged", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    expect(repairOntology(engine, { actor: admin }).steps).toHaveLength(1);
    const { objects, links, lineage } = engine.snapshot();
    const again = repairOntology(engine, { actor: admin });
    expect(again.steps).toEqual([]);
    const after = engine.snapshot();
    expect({ objects: after.objects, links: after.links, lineage: after.lineage }).toEqual({ objects, links, lineage });
    expect(after.audit).toHaveLength(2); // the no-op commit is still audited
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });

  it("does not treat a string role as the admin role", () => {
    const { engine } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })], links: [link("cites", "Doc:d1", "Doc:d9")] });
    const before = JSON.stringify(engine.snapshot());
    const res = repairOntology(engine, { actor: { id: "a1", roles: "admin" } as never });
    expect(res.status).toBe("denied");
    expect(res.audit).toBeUndefined();
    expect(canRepair({ id: "a1", roles: "admin" } as never)).toBe(false);
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });
  it("an admin dry run reports the plan without changing links or appending an audit entry", () => {
    const { engine } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })], links: [link("cites", "Doc:d1", "Doc:d9")] });
    const before = JSON.stringify(engine.snapshot());
    const res = repairOntology(engine, { actor: admin, dryRun: true });
    expect(res.status).toBe("dry_run");
    expect(res.steps).toHaveLength(1);
    expect(res.audit).toBeUndefined();
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });
  it("a non-admin cannot prune dangling lineage edges, and the denial is audited", () => {
    const { engine } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })] });
    engine.lineage.addEdge("source:x", "Doc:d404", "ingest");
    const res = repairOntology(engine, { actor: curator });
    expect(res.status).toBe("denied");
    expect(res.lineageSteps).toEqual([]);
    expect(engine.lineage.all()).toHaveLength(1);
    expect(res.audit?.outcome).toBe("denied");
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });
  it("reports counts that match the lists on dry run, commit and denial", () => {
    const { engine } = loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })], links: [link("cites", "Doc:d1", "Doc:d9")] });
    const denied = repairOntology(engine, { actor: curator });
    expect(denied.counts).toEqual({ steps: 0, lineageSteps: 0, manual: 0 });
    const dry = repairOntology(engine, { actor: admin, dryRun: true });
    expect(dry.counts).toEqual({ steps: dry.steps.length, lineageSteps: dry.lineageSteps.length, manual: dry.manual.length });
    expect(dry.counts.steps).toBe(1);
    const done = repairOntology(engine, { actor: admin });
    expect(done.counts.steps).toBe(1);
  });

  it("binds the committed audit payload hash to the applied plan", () => {
    const a = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const b = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p405")],
    });
    const ra = repairOntology(a.engine, { actor: admin });
    const rb = repairOntology(b.engine, { actor: admin });
    expect(ra.audit?.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ra.audit?.payloadHash).not.toBe(rb.audit?.payloadHash);
  });

  it("planRepair is read-only and deterministic: repeated plans match and the snapshot and audit are untouched", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("cites", "Doc:d1", "Doc:d9"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = JSON.stringify(engine.snapshot());
    const first = planRepair(engine);
    const second = planRepair(engine);
    expect(second).toEqual(first);
    expect(first.steps.map((s) => s.linkId)).toEqual([...first.steps.map((s) => s.linkId)].sort());
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });
});

describe("ontology repair: valid data", () => {
  it("a commit never removes a valid link or object", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    repairOntology(engine, { actor: admin });
    const snap = store.load();
    expect(snap.objects).toHaveLength(2);
    expect(snap.links.map((l) => l.target)).toEqual(["Person:p1"]);
  });

  it("keeps the audit hash chain verifiable across a denied run and a committed run", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    repairOntology(engine, { actor: curator });
    repairOntology(engine, { actor: admin });
    expect(engine.auditLog()).toHaveLength(2);
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });
});

describe("ontology repair: convergence", () => {
  it("leaves nothing to repair after a commit and reports a clean integrity check", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404"), link("cites", "Doc:d1", "Person:p1")],
    });
    repairOntology(engine, { actor: admin });
    expect(planRepair(engine).counts).toEqual({ steps: 0, lineageSteps: 0, manual: 0 });
    expect(checkIntegrity(engine).ok).toBe(true);
  });

  it("commits exactly the steps the earlier plan listed", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404"), link("cites", "Doc:d1", "Person:p1")],
    });
    const planned = planRepair(engine).steps;
    const res = repairOntology(engine, { actor: admin });
    expect(res.steps).toEqual(planned);
  });
});

describe("ontology repair: persistence", () => {
  it("persists a committed repair so a fresh engine on the same store sees no broken links", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    repairOntology(engine, { actor: admin });
    const fresh = new OntologyEngine(registry(), { store, clock });
    expect(planRepair(fresh).counts).toEqual({ steps: 0, lineageSteps: 0, manual: 0 });
    expect(store.load().links).toHaveLength(1);
  });
});

describe("ontology repair: clean state", () => {
  it("a committed repair on an already clean ontology removes nothing and keeps links intact", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1")],
    });
    const res = repairOntology(engine, { actor: admin });
    expect(res.steps).toEqual([]);
    expect(store.load().links).toHaveLength(1);
  });
});

describe("ontology repair: role handling", () => {
  it("canRepair accepts an admin who also holds other roles and rejects an empty role list", () => {
    expect(canRepair({ id: "m1", roles: ["curator", "admin"] })).toBe(true);
    expect(canRepair({ id: "m2", roles: [] })).toBe(false);
  });

  it("a denied non-admin commit leaves stored links untouched", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const res = repairOntology(engine, { actor: curator });
    expect(res.status).toBe("denied");
    expect(store.load().links).toHaveLength(1);
  });

  it("rejects a non-boolean dryRun instead of committing, leaving links and audit untouched", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = engine.snapshot().audit.length;
    const res = repairOntology(engine, { actor: { id: "a1", roles: ["admin"] }, dryRun: "true" as unknown as boolean });
    expect(res.status).toBe("denied");
    expect(res.errors).toEqual(["dryRun must be a boolean"]);
    expect(store.load().links).toHaveLength(1);
    expect(engine.snapshot().audit.length).toBe(before);
  });
  it("a non-admin dry run is denied without writing an audit entry", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = engine.snapshot().audit.length;
    const res = repairOntology(engine, { actor: curator, dryRun: true });
    expect(res.status).toBe("denied");
    expect(res.audit).toBeUndefined();
    expect(engine.snapshot().audit.length).toBe(before);
    expect(engine.snapshot().links).toHaveLength(1);
  });
});

describe("ontology repair: dry run repeatability", () => {
  it("an admin dry run twice returns the same plan and leaves the persisted store untouched", () => {
    const { engine, store } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const first = repairOntology(engine, { actor: admin, dryRun: true });
    const second = repairOntology(engine, { actor: admin, dryRun: true });
    expect(first.status).toBe("dry_run");
    expect(second.steps).toEqual(first.steps);
    expect(store.load().links).toHaveLength(1);
  });
});

describe("ontology repair: actor validation", () => {
  it("denies a missing actor or non-array roles without auditing or changing anything", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = engine.snapshot().audit.length;
    for (const actor of [null, undefined, { id: "a", roles: "admin" }] as unknown as Array<{ id: string; roles: string[] }>) {
      const res = repairOntology(engine, { actor });
      expect(res.status).toBe("denied");
      expect(res.errors).toEqual(["an authenticated actor is required"]);
    }
    expect(engine.snapshot().audit.length).toBe(before);
    expect(engine.snapshot().links).toHaveLength(1);
  });

  it("denies a whitespace-only actor id without auditing or changing anything", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = engine.snapshot().audit.length;
    const res = repairOntology(engine, { actor: { id: "   ", roles: ["admin"] } });
    expect(res.status).toBe("denied");
    expect(res.errors).toEqual(["an authenticated actor is required"]);
    expect(engine.snapshot().audit.length).toBe(before);
    expect(engine.snapshot().links).toHaveLength(1);
  });
  it("denies a non-boolean dryRun from a non-admin without auditing", () => {
    const { engine } = loaded({ objects: [], links: [] });
    const res = repairOntology(engine, { actor: curator, dryRun: 1 as unknown as boolean });
    expect(res.status).toBe("denied");
    expect(res.audit).toBeUndefined();
    expect(engine.snapshot().audit).toHaveLength(0);
  });
  it("plans one step for a link whose source and target are both missing", () => {
    const { engine } = loaded({ objects: [], links: [link("authored_by", "Doc:d404", "Person:p404")] });
    const plan = planRepair(engine);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({ op: "unlink", issue: "link_dangling", linkId: "authored_by|Doc:d404|Person:p404" });
    expect(plan.counts.manual).toBe(0);
  });
  it("sorts planned steps by link id regardless of storage order", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9"), link("authored_by", "Doc:d1", "Person:p2"), link("authored_by", "Doc:d1", "Person:p5")],
    });
    const ids = planRepair(engine).steps.map((s) => s.linkId);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    expect(ids).toHaveLength(3);
  });
  it("lists one unlink change per planned step in the committed audit entry", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9"), link("authored_by", "Doc:d1", "Person:p2")],
    });
    const planned = planRepair(engine).steps.map((s) => s.linkId);
    const res = repairOntology(engine, { actor: admin });
    expect(res.status).toBe("committed");
    const changes = (res.audit?.changes ?? []) as Array<{ op: string; linkId: string }>;
    expect(changes.map((c) => c.op)).toEqual(["unlink", "unlink"]);
    expect(changes.map((c) => c.linkId).sort()).toEqual([...planned].sort());
  });
  it("binds the committed payload hash to the applied plan, so different repairs differ", () => {
    const mk = (target: string) => loaded({ objects: [obj("Doc", "d1", { id: "d1", title: "A" })], links: [link("authored_by", "Doc:d1", target)] }).engine;
    const a = repairOntology(mk("Person:p1"), { actor: admin });
    const b = repairOntology(mk("Person:p2"), { actor: admin });
    expect(a.status).toBe("committed");
    expect(b.status).toBe("committed");
    expect(a.audit?.payloadHash).not.toBe(b.audit?.payloadHash);
  });
  it("planRepair is read-only: it neither changes the snapshot nor appends audit entries", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9")],
    });
    const before = JSON.stringify(engine.snapshot());
    planRepair(engine);
    planRepair(engine);
    expect(JSON.stringify(engine.snapshot())).toBe(before);
    expect(engine.snapshot().audit).toHaveLength(0);
  });
  it("a dry run reports exactly the steps a subsequent commit applies", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404"), link("cites", "Doc:d1", "Person:p1")],
    });
    const dry = repairOntology(engine, { actor: admin, dryRun: true });
    const done = repairOntology(engine, { actor: admin });
    expect(dry.status).toBe("dry_run");
    expect(done.status).toBe("committed");
    expect(done.steps).toEqual(dry.steps);
    expect(done.counts).toEqual(dry.counts);
  });
  it("a second committed repair after a successful one finds nothing to do", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9")],
    });
    expect(repairOntology(engine, { actor: admin }).status).toBe("committed");
    expect(planRepair(engine).steps).toHaveLength(0);
    const links = JSON.stringify(engine.snapshot().links);
    repairOntology(engine, { actor: admin });
    expect(JSON.stringify(engine.snapshot().links)).toBe(links);
  });
  it("a committed repair never modifies or removes objects, only links", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p9")],
    });
    const objects = JSON.stringify(engine.snapshot().objects);
    expect(repairOntology(engine, { actor: admin }).status).toBe("committed");
    expect(JSON.stringify(engine.snapshot().objects)).toBe(objects);
  });
  it("a curator's committed repair is denied, keeps links and records one denied audit entry", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9")],
    });
    const links = JSON.stringify(engine.snapshot().links);
    const res = repairOntology(engine, { actor: curator });
    expect(res.status).toBe("denied");
    expect(JSON.stringify(engine.snapshot().links)).toBe(links);
    expect(engine.snapshot().audit).toHaveLength(1);
    expect(engine.snapshot().audit[0]).toMatchObject({ actorId: "c1", action: "repair_ontology", outcome: "denied" });
  });
  it("a dry run leaves every link untouched", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p9")],
    });
    const links = JSON.stringify(engine.snapshot().links);
    expect(repairOntology(engine, { actor: admin, dryRun: true }).status).toBe("dry_run");
    expect(JSON.stringify(engine.snapshot().links)).toBe(links);
  });
  it("a committed repair on a healthy ontology changes no links or objects", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1")],
    });
    const before = JSON.stringify([engine.snapshot().objects, engine.snapshot().links]);
    repairOntology(engine, { actor: admin });
    expect(JSON.stringify([engine.snapshot().objects, engine.snapshot().links])).toBe(before);
  });
  it("a committed repair keeps valid links and prunes only the dangling one", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" })],
      links: [link("authored_by", "Doc:d1", "Person:p1"), link("authored_by", "Doc:d1", "Person:p404")],
    });
    expect(repairOntology(engine, { actor: admin }).status).toBe("committed");
    const left = engine.snapshot().links;
    expect(left).toHaveLength(1);
    expect(JSON.stringify(left[0])).toContain("Person:p1");
    expect(JSON.stringify(left[0])).not.toContain("p404");
  });
  it("planRepair is deterministic: two calls on the same snapshot return equal plans", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404"), link("authored_by", "Doc:d2", "Person:p405")],
    });
    expect(planRepair(engine)).toEqual(planRepair(engine));
  });
  it("is append-only: earlier audit entries are unchanged after a later committed repair", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    repairOntology(engine, { actor: curator });
    const before = JSON.stringify(engine.auditLog());
    repairOntology(engine, { actor: admin });
    const after = engine.auditLog();
    expect(after).toHaveLength(2);
    expect(JSON.stringify([after[0]])).toBe(before);
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });
});

describe("ontology repair: actor validation", () => {
  it("denies a whitespace-only actor id without auditing or changing anything", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    const before = JSON.stringify(engine.snapshot());
    const res = repairOntology(engine, { actor: { id: "   ", roles: ["admin"] } });
    expect(res.status).toBe("denied");
    expect(res.errors).toEqual(["an authenticated actor is required"]);
    expect(engine.auditLog()).toHaveLength(0);
    expect(JSON.stringify(engine.snapshot())).toBe(before);
  });
});

describe("ontology repair: audit chain", () => {
  it("keeps the audit hash chain verifiable after a denied repair followed by a committed one", () => {
    const { engine } = loaded({
      objects: [obj("Doc", "d1", { id: "d1", title: "A" })],
      links: [link("authored_by", "Doc:d1", "Person:p404")],
    });
    expect(repairOntology(engine, { actor: curator }).status).toBe("denied");
    expect(repairOntology(engine, { actor: admin }).status).toBe("committed");
    expect(engine.auditLog()).toHaveLength(2);
    expect(engine.verifyAudit()).toEqual({ ok: true });
  });
});
