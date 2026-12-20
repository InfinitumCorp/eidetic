import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEideticOntology, ingestBatch, JsonFileOntologyStore, validateIngestBatch, type Actor, type IngestBatch } from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const curator: Actor = { id: "cur", roles: ["curator"] };
const admin: Actor = { id: "root", roles: ["admin"] };
const reader: Actor = { id: "rev", roles: ["reader", "auditor"] };

function batch(): IngestBatch {
  return {
    source: { id: "s1", kind: "upload", uri: "file://notes.md" },
    document: {
      id: "doc1",
      title: "Notes",
      chunks: [
        { id: "c1", ordinal: 0, text: "Ann met Bob in Paris", entities: [{ id: "ann", name: "Ann", kind: "person" }, { id: "paris", name: "Paris", kind: "place" }] },
        { id: "c2", ordinal: 1, text: "Bob likes tea", entities: [{ id: "bob", name: "Bob", kind: "person" }] },
      ],
    },
    memories: [
      { id: "m1", content: "Ann met Bob in Paris", owner: "alice", chunkIds: ["c1"], tags: [{ id: "place", label: "Place" }] },
      { id: "m2", content: "Bob likes tea", owner: "alice", chunkIds: ["c2"], tags: [{ id: "food", label: "Food" }] },
    ],
  };
}

describe("ontology ingest", () => {
  it("writes source, document, chunks, entities, memories and tags with links in one commit", () => {
    const o = createEideticOntology({ clock });
    const r = ingestBatch(o.engine, { actor: curator, batch: batch() });
    expect(r.status).toBe("committed");
    expect(r.counts).toEqual({ created: 11, updated: 0, linked: 9, unchanged: 0 });
    const e = o.engine;
    expect(e.getObject("Memory:m1")?.properties).toMatchObject({ owner: "alice", createdAt: "2026-12-20T00:00:00.000Z" });
    expect(e.getObject("Document:doc1")?.properties.uri).toBe("file://notes.md");
    expect(e.neighbours("Document:doc1", { linkType: "has_chunk" }).map((n) => n.object.id).sort()).toEqual(["c1", "c2"]);
    expect(e.neighbours("Chunk:c1", { linkType: "mentions" }).map((n) => n.object.id).sort()).toEqual(["ann", "paris"]);
    expect(e.neighbours("Memory:m1", { linkType: "derived_from" })[0]!.object.id).toBe("s1");
    expect(e.neighbours("Memory:m2", { linkType: "tagged" })[0]!.object.id).toBe("food");
    expect(r.audit).toMatchObject({ action: "ingest", outcome: "committed", target: "Source:s1", actorId: "cur" });
    expect(e.verifyAudit()).toEqual({ ok: true });
  });

  it("records instance lineage so impact and provenance work per object", () => {
    const o = createEideticOntology({ clock });
    ingestBatch(o.engine, { actor: curator, batch: batch() });
    const l = o.engine.lineage;
    const impact = l.impact("Source:s1").map((i) => i.node);
    expect(impact).toEqual(expect.arrayContaining(["Document:doc1", "Chunk:c1", "Chunk:c2", "Entity:ann", "Entity:bob", "Memory:m1", "Memory:m2"]));
    const prov = l.provenance("Memory:m1").map((i) => i.node);
    expect(prov).toEqual(expect.arrayContaining(["Source:s1", "Chunk:c1", "Document:doc1", "agent:cur"]));
    expect(prov).not.toContain("Chunk:c2");
    expect(l.provenance("Entity:bob").map((i) => i.node)).toEqual(expect.arrayContaining(["Chunk:c2", "Document:doc1", "Source:s1"]));
  });

  it("is idempotent: re-ingesting the same batch changes nothing, a changed field is updated", () => {
    const o = createEideticOntology({ clock });
    ingestBatch(o.engine, { actor: curator, batch: batch() });
    const again = ingestBatch(o.engine, { actor: curator, batch: batch() });
    expect(again.status).toBe("committed");
    expect(again.changes).toEqual([]);
    expect(again.counts.created + again.counts.updated + again.counts.linked).toBe(0);
    expect(o.engine.getObject("Memory:m1")?.revision).toBe(1);

    const edited = batch();
    edited.memories![0]!.content = "Ann met Bob in Lyon";
    const r = ingestBatch(o.engine, { actor: curator, batch: edited });
    expect(r.changes).toEqual([{ op: "update", ref: "Memory:m1", set: { content: "Ann met Bob in Lyon" } }]);
    expect(o.engine.getObject("Memory:m1")?.properties).toMatchObject({ content: "Ann met Bob in Lyon", createdAt: "2026-12-20T00:00:00.000Z" });
  });

  it("dry run returns the plan and lineage without writing or auditing", () => {
    const o = createEideticOntology({ clock });
    const r = ingestBatch(o.engine, { actor: curator, batch: batch(), dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(r.changes.length).toBe(20);
    expect(r.lineage).toContainEqual({ from: "Chunk:c1", to: "Memory:m1", transformation: "memory_extraction" });
    expect(o.engine.getObject("Source:s1")).toBeUndefined();
    expect(o.engine.lineage.provenance("Memory:m1")).toEqual([]);
    expect(o.engine.auditLog()).toEqual([]);
  });

  it("denies readers and audits the denial (but not on a dry run)", () => {
    const o = createEideticOntology({ clock });
    expect(ingestBatch(o.engine, { actor: reader, batch: batch(), dryRun: true }).status).toBe("denied");
    expect(o.engine.auditLog()).toEqual([]);
    const r = ingestBatch(o.engine, { actor: reader, batch: batch() });
    expect(r.status).toBe("denied");
    expect(r.audit).toMatchObject({ outcome: "denied", action: "ingest", actorId: "rev" });
    expect(o.engine.getObject("Source:s1")).toBeUndefined();
    expect(ingestBatch(o.engine, { actor: { id: "", roles: [] }, batch: batch() }).status).toBe("denied");
  });

  it("keeps ingested text out of the audit trail", () => {
    const o = createEideticOntology({ clock });
    const r = ingestBatch(o.engine, { actor: admin, batch: batch() });
    const text = JSON.stringify(r.audit);
    expect(text).not.toContain("likes tea");
    expect(text).not.toContain("Paris");
    expect(r.audit!.changes).toContainEqual({ op: "create", ref: "Memory:m1", fields: ["content", "createdAt", "id", "owner"] });
  });

  it("rejects malformed batches before planning", () => {
    const bad = batch();
    bad.document!.chunks!.push({ id: "c1", ordinal: -1, text: "" });
    bad.memories![0]!.owner = "";
    const errors = validateIngestBatch(bad);
    expect(errors).toEqual(expect.arrayContaining(["chunk 'c1' appears twice", "chunks[2].ordinal must be a non-negative integer", "chunks[2].text is required", "memories[0].owner is required"]));
    const o = createEideticOntology({ clock });
    expect(ingestBatch(o.engine, { actor: curator, batch: { source: { id: "a:b", kind: "x" } } }).errors).toEqual(["source.id must be an id without spaces or ':'"]);
    expect(ingestBatch(o.engine, { actor: curator, batch: bad }).status).toBe("invalid");
    expect(o.engine.auditLog()).toEqual([]);
  });

  it("enforces batch limits and tolerates non-object or null entries", () => {
    expect(validateIngestBatch(null as unknown as IngestBatch)).toEqual(["batch must be an object"]);
    expect(validateIngestBatch({} as IngestBatch)).toEqual(["source is required"]);
    const big: IngestBatch = {
      source: { id: "s", kind: "k" },
      document: { id: "d", title: "t", chunks: Array.from({ length: 1001 }, (_, i) => ({ id: `c${i}`, ordinal: i, text: "x" })) },
      memories: Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}`, content: "x", owner: "o" })),
    };
    expect(validateIngestBatch(big)).toEqual(expect.arrayContaining(["at most 1000 chunks per batch", "at most 1000 memories per batch"]));
    const sloppy = { source: { id: "s", kind: "k" }, document: { id: "d", title: "t", chunks: [null] }, memories: [null] } as unknown as IngestBatch;
    expect(() => validateIngestBatch(sloppy)).not.toThrow();
    expect(validateIngestBatch(sloppy).length).toBeGreaterThan(0);
    const dates = { source: { id: "s", kind: "k" }, memories: [{ id: "m", content: "x", owner: "o", createdAt: "not-a-date" }] };
    expect(validateIngestBatch(dates)).toEqual(["memories[0].createdAt must be a date-time"]);
  });

  it("denies a missing actor and reports an over-long merge chain as invalid", () => {
    const o = createEideticOntology({ clock });
    const r = ingestBatch(o.engine, { actor: undefined as unknown as Actor, batch: batch() });
    expect(r.status).toBe("denied");
    expect(o.engine.auditLog()).toEqual([]);

    ingestBatch(o.engine, { actor: curator, batch: batch() });
    for (let i = 0; i < 20; i++) o.engine.createObject("Entity", { id: `e${i}`, name: "E", ...(i < 19 ? { mergedInto: `e${i + 1}` } : {}) });
    const b = batch();
    b.document!.chunks![1]!.entities!.push({ id: "e0", name: "E" });
    const long = ingestBatch(o.engine, { actor: curator, batch: b });
    expect(long.status).toBe("invalid");
    expect(long.errors).toEqual(["Entity:e0 has a merge chain longer than 16"]);
  });

  it("is all-or-nothing: one bad memory leaves the whole batch unwritten", () => {
    const o = createEideticOntology({ clock });
    const b = batch();
    b.memories![1]!.chunkIds = ["nope"];
    const r = ingestBatch(o.engine, { actor: curator, batch: b });
    expect(r.status).toBe("invalid");
    expect(r.errors).toEqual(["Memory:m2 cites chunks that do not exist: nope"]);
    expect(o.engine.getObject("Source:s1")).toBeUndefined();
    expect(o.engine.getObject("Memory:m1")).toBeUndefined();
  });

  it("refuses to move a chunk to another document, re-own or re-source a memory", () => {
    const o = createEideticOntology({ clock });
    ingestBatch(o.engine, { actor: curator, batch: batch() });
    const moved = batch();
    moved.document!.id = "doc2";
    expect(ingestBatch(o.engine, { actor: curator, batch: moved }).errors).toEqual(expect.arrayContaining(["Chunk:c1 already belongs to Document:doc1"]));
    const reowned = batch();
    reowned.memories![0]!.owner = "mallory";
    expect(ingestBatch(o.engine, { actor: curator, batch: reowned }).errors).toEqual(["Memory:m1 belongs to another owner; ingest cannot change a memory's owner"]);
    const resourced: IngestBatch = { source: { id: "s2", kind: "chat" }, memories: [{ id: "m1", content: "x", owner: "alice" }] };
    expect(ingestBatch(o.engine, { actor: curator, batch: resourced }).errors).toEqual(["Memory:m1 is already derived from Source:s1"]);
    expect(o.engine.getObject("Memory:m1")?.properties.owner).toBe("alice");
  });

  it("respects curation: forgotten memories stay forgotten, mentions of a merged entity go to the survivor", () => {
    const o = createEideticOntology({ clock });
    ingestBatch(o.engine, { actor: curator, batch: batch() });
    expect(o.actions.run("forget_memory", { actor: admin, params: { memoryId: "m2", reason: "user asked" } }).status).toBe("committed");
    o.engine.createObject("Entity", { id: "ann2", name: "Ann", kind: "person" });
    expect(o.actions.run("merge_entities", { actor: curator, params: { entityId: "ann", intoEntityId: "ann2" } }).status).toBe("committed");

    const next = batch();
    next.document!.chunks![1]!.entities!.push({ id: "ann", name: "Ann" });
    next.memories![1]!.content = "Bob likes coffee";
    const r = ingestBatch(o.engine, { actor: curator, batch: next });
    expect(r.status).toBe("committed");
    expect(r.skipped).toEqual(expect.arrayContaining([
      { ref: "Memory:m2", reason: "forgotten; ingest does not revive forgotten memories" },
      { ref: "Entity:ann", reason: "merged into Entity:ann2; mention recorded there" },
    ]));
    expect(o.engine.getObject("Memory:m2")?.properties).toMatchObject({ forgotten: true, content: "Bob likes tea" });
    expect(o.engine.neighbours("Chunk:c2", { linkType: "mentions" }).map((n) => n.object.id).sort()).toEqual(["ann2", "bob"]);
    expect(o.engine.neighbours("Entity:ann", { linkType: "mentions", direction: "in" })).toEqual([]);
  });

  it("re-ingest never renames entities or tags, keeps createdAt, and a mistyped optional field rejects the whole batch", () => {
    const o = createEideticOntology({ clock });
    ingestBatch(o.engine, { actor: curator, batch: batch() });
    const next = batch();
    next.document!.chunks![0]!.entities![0]!.name = "Annabel";
    next.memories![0]!.tags![0]!.label = "Renamed";
    next.memories![0]!.createdAt = "2020-01-01T00:00:00Z";
    const r = ingestBatch(o.engine, { actor: curator, batch: next });
    expect(r.status).toBe("committed");
    expect(r.counts).toMatchObject({ created: 0, updated: 0, linked: 0 });
    expect(o.engine.getObject("Entity:ann")?.properties.name).toBe("Ann");
    expect(o.engine.getObject("Tag:place")?.properties.label).toBe("Place");
    expect(o.engine.getObject("Memory:m1")?.properties.createdAt).toBe("2026-12-20T00:00:00.000Z");

    const o2 = createEideticOntology({ clock });
    const bad = batch();
    (bad.document!.chunks![0]!.entities![0] as unknown as { kind: unknown }).kind = 42;
    expect(ingestBatch(o2.engine, { actor: curator, batch: bad }).status).toBe("invalid");
    expect(o2.engine.getObject("Source:s1")).toBeUndefined();
    expect(o2.engine.auditLog()).toEqual([]);
  });

  it("feeds governed metrics and survives a JSON persistence round-trip", () => {
    const dir = mkdtempSync(join(tmpdir(), "onto-ingest-"));
    try {
      const path = join(dir, "o.json");
      const a = createEideticOntology({ clock, store: new JsonFileOntologyStore(path) });
      ingestBatch(a.engine, { actor: curator, batch: batch() });
      a.engine.updateObject("Memory:m1", { recallQueries: 4, recallHits: 3 });
      const b = createEideticOntology({ clock, store: new JsonFileOntologyStore(path) });
      expect(b.engine.metricValue("recall_hit_rate")).toBe(0.75);
      expect(b.engine.lineage.provenance("Memory:m1").map((i) => i.node)).toContain("Chunk:c1");
      expect(b.engine.verifyAudit()).toEqual({ ok: true });
      expect(ingestBatch(b.engine, { actor: curator, batch: batch() }).changes).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
