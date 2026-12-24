// © Infinitum Corporation®. All rights reserved.
import { describe, expect, it, vi } from "vitest";
import { checkIntegrity, createEideticOntology, emptySnapshot, ingestBatch, MemoryOntologyStore, OntologyEngine, OntologyRegistry, type OntologySnapshot } from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const at = "2026-12-20T00:00:00.000Z";

function registry(): OntologyRegistry {
  const r = new OntologyRegistry(clock);
  r.registerObjectType({ name: "Doc", primaryKey: "id", properties: { id: { type: "string", required: true }, title: { type: "string", required: true } } });
  r.registerObjectType({ name: "Person", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  r.registerLinkType({ name: "authored_by", sourceType: "Doc", targetType: "Person", cardinality: "many-to-one" });
  r.registerMetric({ name: "doc_count", objectType: "Doc", aggregation: "count" });
  return r;
}

function loaded(r: OntologyRegistry, snap: Partial<OntologySnapshot>): OntologyEngine {
  const store = new MemoryOntologyStore();
  store.save({ ...emptySnapshot(), ...snap });
  return new OntologyEngine(r, { store, clock });
}

const obj = (type: string, id: string, properties: Record<string, unknown>) => ({ type, id, properties, createdAt: at, updatedAt: at, revision: 1 });
const link = (linkType: string, source: string, target: string) => ({ id: `${linkType}|${source}|${target}`, linkType, source, target, createdAt: at });

describe("ontology integrity check", () => {
  it("reports a clean seeded ontology with ingested data as ok", () => {
    const o = createEideticOntology({ clock });
    const res = ingestBatch(o.engine, {
      actor: { id: "pipe", roles: ["curator"] },
      batch: {
        source: { id: "s1", kind: "upload" },
        document: { id: "d1", title: "Plan", chunks: [{ id: "c1", ordinal: 0, text: "secret words", entities: [{ id: "e1", name: "Ada" }] }] },
        memories: [{ id: "m1", content: "remember secret words", owner: "u1", chunkIds: ["c1"], tags: [{ id: "t1", label: "work" }] }],
      },
    });
    expect(res.status).toBe("committed");
    const report = checkIntegrity(o.engine);
    expect(report.issues).toEqual([]);
    expect(report).toMatchObject({ ok: true, checkedAt: at, counts: { errors: 0, warnings: 0, auditEntries: 1 } });
    expect(report.counts.objects).toBeGreaterThanOrEqual(5);
    expect(report.counts.lineageEdges).toBeGreaterThan(0);
  });

  it("finds objects that drifted from the current schema without echoing their values", () => {
    const e = loaded(registry(), {
      objects: [
        obj("Doc", "d1", { id: "d1", title: "Fine" }),
        obj("Doc", "d2", { id: "d2" }), // title became required
        obj("Doc", "d3", { id: "d3", title: 42, extra: "classified-value" }),
        obj("Doc", "d4", { id: "other", title: "Wrong key" }),
        obj("Ghost", "g1", { id: "g1" }),
      ],
    });
    const report = checkIntegrity(e);
    expect(report.ok).toBe(false);
    const by = (kind: string) => report.issues.filter((i) => i.kind === kind).map((i) => `${i.subject}: ${i.detail}`);
    expect(by("object_schema")).toEqual(["Doc:d2: missing required property 'title'", "Doc:d3: unknown property 'extra' on 'Doc'", "Doc:d3: property 'title' must be string"]);
    expect(by("object_key_mismatch")).toEqual(["Doc:d4: id does not match primary key 'id'"]);
    expect(by("object_unknown_type")).toEqual(["Ghost:g1: object type 'Ghost' is not registered"]);
    expect(JSON.stringify(report)).not.toContain("classified-value");
    expect(report.counts).toMatchObject({ objects: 5, errors: 5, warnings: 0 });
  });

  it("warns, without failing, about objects of a deprecated type", () => {
    const r = registry();
    const e = loaded(r, { objects: [obj("Person", "p1", { id: "p1" })] });
    r.deprecateObjectType("Person", "people move to the directory");
    const report = checkIntegrity(e);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([{ kind: "object_deprecated_type", severity: "warning", subject: "Person:p1", detail: "object type 'Person' is deprecated" }]);
  });

  it("finds dangling links, wrong end types, unknown link types and broken cardinality", () => {
    const e = loaded(registry(), {
      objects: [obj("Doc", "d1", { id: "d1", title: "A" }), obj("Person", "p1", { id: "p1" }), obj("Person", "p2", { id: "p2" })],
      links: [
        link("authored_by", "Doc:d1", "Person:p1"),
        link("authored_by", "Doc:d1", "Person:p2"), // many-to-one: a doc has one author
        link("authored_by", "Doc:d9", "Person:p1"),
        link("authored_by", "Person:p1", "Person:p2"),
        link("reviewed_by", "Doc:d1", "Person:p1"),
      ],
    });
    const report = checkIntegrity(e);
    const kinds = report.issues.map((i) => `${i.kind} ${i.subject} ${i.detail}`);
    expect(kinds).toEqual([
      "link_dangling authored_by|Doc:d9|Person:p1 source 'Doc:d9' does not exist",
      "link_type_mismatch authored_by|Person:p1|Person:p2 source must be Doc, is Person",
      "link_unknown_type reviewed_by|Doc:d1|Person:p1 link type 'reviewed_by' is not registered",
      "link_cardinality Doc:d1 source of 2 'authored_by' links, many-to-one allows 1",
    ]);
    expect(report.ok).toBe(false);
  });

  it("warns about lineage that points at missing objects, fields or metrics and ignores external nodes", () => {
    const e = loaded(registry(), { objects: [obj("Doc", "d1", { id: "d1", title: "A" })] });
    e.lineage.addEdge("source:crm", "Doc:d1", "ingest");
    e.lineage.addEdge("Doc.title", "metric:doc_count", "count");
    e.lineage.addEdge("agent:bot", "Doc:gone", "action:pin");
    e.lineage.addEdge("Doc.subtitle", "metric:doc_count", "derive");
    e.lineage.addEdge("Doc:d1", "metric:retired", "feeds");
    e.lineage.addEdge("Widget:w1", "dashboard:ops", "feeds"); // Widget is not an ontology type: external
    const report = checkIntegrity(e);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([
      { kind: "lineage_dangling_object", severity: "warning", subject: "agent:bot -> Doc:gone", detail: "'Doc:gone' does not exist" },
      { kind: "lineage_unknown_field", severity: "warning", subject: "Doc.subtitle -> metric:doc_count", detail: "'Doc' has no property 'subtitle'" },
      { kind: "lineage_unknown_metric", severity: "warning", subject: "Doc:d1 -> metric:retired", detail: "metric 'retired' is not registered" },
    ]);
    expect(report.counts).toMatchObject({ lineageEdges: 6, warnings: 3, errors: 0 });
  });

  it("treats inherited object keys as unknown lineage fields", () => {
    const e = loaded(registry(), {});
    e.lineage.addEdge("Doc.constructor", "metric:doc_count", "derive");
    expect(checkIntegrity(e).issues).toEqual([
      { kind: "lineage_unknown_field", severity: "warning", subject: "Doc.constructor -> metric:doc_count", detail: "'Doc' has no property 'constructor'" },
    ]);
  });

  it("only reads: the snapshot and audit trail are unchanged by a check", () => {
    const o = createEideticOntology({ clock });
    const before = JSON.stringify(o.engine.snapshot());
    checkIntegrity(o.engine);
    checkIntegrity(o.engine);
    expect(JSON.stringify(o.engine.snapshot())).toBe(before);
  });

  it("reports a broken audit chain as an error naming the sequence number", () => {
    // The engine refuses to load a broken chain, so simulate one appearing after load.
    const o = createEideticOntology({ clock });
    vi.spyOn(o.engine, "verifyAudit").mockReturnValue({ ok: false, brokenAt: 3, reason: "entry hash does not match its content" });
    const report = checkIntegrity(o.engine);
    expect(report.ok).toBe(false);
    expect(report.counts.errors).toBe(1);
    expect(report.issues).toEqual([
      { kind: "audit_chain", severity: "error", subject: "seq 3", detail: "entry hash does not match its content" },
    ]);
  });

  it("reports a clean empty engine as ok", () => {
    const rep = checkIntegrity(loaded(registry(), {}));
    expect(rep.ok).toBe(true);
    expect(rep.issues).toEqual([]);
  });
});
