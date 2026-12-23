import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonFileOntologyStore, LineageGraph, MemoryOntologyStore, OntologyEngine, OntologyRegistry, OntologyValidationError } from "./index.js";
import { MAX_TRAVERSAL_DEPTH, parseRef, ref } from "./engine.js";

const clock = () => new Date("2026-12-20T00:00:00Z");

function graph(): OntologyEngine {
  const r = new OntologyRegistry(clock);
  r.registerObjectType({ name: "Doc", primaryKey: "id", properties: { id: { type: "string", required: true }, title: { type: "string", required: true }, words: { type: "integer" }, lang: { type: "string" } } });
  r.registerObjectType({ name: "Part", primaryKey: "id", properties: { id: { type: "string", required: true } } });
  r.registerObjectType({ name: "Person", primaryKey: "id", properties: { id: { type: "string", required: true }, spouse: { type: "string" } } });
  r.registerLinkType({ name: "has_part", sourceType: "Doc", targetType: "Part", cardinality: "one-to-many" });
  r.registerLinkType({ name: "cites", sourceType: "Doc", targetType: "Doc", cardinality: "many-to-many" });
  r.registerLinkType({ name: "married", sourceType: "Person", targetType: "Person", cardinality: "one-to-one" });
  r.registerLinkType({ name: "authored_by", sourceType: "Doc", targetType: "Person", cardinality: "many-to-one" });
  r.registerMetric({ name: "doc_count", objectType: "Doc", aggregation: "count" });
  r.registerMetric({ name: "avg_words", objectType: "Doc", aggregation: "avg", property: "words" });
  r.registerMetric({ name: "max_words", objectType: "Doc", aggregation: "max", property: "words" });
  r.registerMetric({ name: "total_words", objectType: "Doc", aggregation: "sum", property: "words" });
  return new OntologyEngine(r, { clock });
}

describe("ontology engine writes", () => {
  it("creates, updates and versions objects with validation", () => {
    const e = graph();
    const d = e.createObject("Doc", { id: "d1", title: "One", words: 10 });
    expect(d).toMatchObject({ type: "Doc", id: "d1", revision: 1 });
    const u = e.updateObject("Doc:d1", { words: 12 });
    expect(u.revision).toBe(2);
    expect(u.properties.words).toBe(12);
    expect(() => e.createObject("Doc", { id: "d1", title: "dup" })).toThrow(/already exists/);
    expect(() => e.createObject("Doc", { id: "d2" })).toThrow(/missing required property 'title'/);
    expect(() => e.updateObject("Doc:d1", { words: 1.5 })).toThrow(/integer/);
    expect(() => e.updateObject("Doc:d1", { id: "d9" })).toThrow(/primary key/);
    expect(() => e.updateObject("Doc:d1", { title: null })).toThrow(/cannot be cleared/);
  });

  it("refuses new objects of a deprecated type", () => {
    const e = graph();
    e.registry.deprecateObjectType("Part", "parts are folded into Doc");
    expect(() => e.createObject("Part", { id: "p1" })).toThrow(/deprecated/);
  });

  it("applies a batch all-or-nothing", () => {
    const e = graph();
    expect(() => e.applyChanges([{ op: "create", type: "Doc", properties: { id: "d1", title: "x" } }, { op: "link", linkType: "has_part", source: "Doc:d1", target: "Part:missing" }])).toThrow(/does not exist/);
    expect(e.getObject("Doc:d1")).toBeUndefined();
    expect(e.planChanges([{ op: "create", type: "Doc", properties: { id: "d1", title: "x" } }])).toEqual([]);
    expect(e.getObject("Doc:d1")).toBeUndefined();
  });

  it("enforces link endpoint types and every cardinality", () => {
    const e = graph();
    for (const id of ["d1", "d2"]) e.createObject("Doc", { id, title: id });
    for (const id of ["p1", "p2"]) e.createObject("Part", { id });
    for (const id of ["a", "b", "c"]) e.createObject("Person", { id });
    expect(() => e.link("has_part", "Part:p1", "Doc:d1")).toThrow(/needs a Doc source/);
    e.link("has_part", "Doc:d1", "Part:p1");
    e.link("has_part", "Doc:d1", "Part:p2"); // one-to-many: a doc has many parts
    expect(() => e.link("has_part", "Doc:d2", "Part:p1")).toThrow(/already the target/);
    e.link("married", "Person:a", "Person:b");
    expect(() => e.link("married", "Person:a", "Person:c")).toThrow(/one-to-one/);
    expect(() => e.link("married", "Person:c", "Person:b")).toThrow(/one-to-one/);
    e.link("authored_by", "Doc:d1", "Person:a");
    e.link("authored_by", "Doc:d2", "Person:a"); // many-to-one
    expect(() => e.link("authored_by", "Doc:d1", "Person:b")).toThrow(/many-to-one/);
    e.link("cites", "Doc:d1", "Doc:d2");
    e.link("cites", "Doc:d2", "Doc:d1");
    expect(e.link("cites", "Doc:d1", "Doc:d2").id).toBe("cites|Doc:d1|Doc:d2"); // idempotent
    e.unlink("has_part", "Doc:d1", "Part:p1");
    e.link("has_part", "Doc:d2", "Part:p1");
    expect(() => e.unlink("has_part", "Doc:d1", "Part:p1")).toThrow(/no 'has_part' link/);
  });
});

describe("ontology engine queries", () => {
  function seeded(): OntologyEngine {
    const e = graph();
    e.createObject("Doc", { id: "d1", title: "Alpha notes", words: 100, lang: "en" });
    e.createObject("Doc", { id: "d2", title: "Beta", words: 300, lang: "en" });
    e.createObject("Doc", { id: "d3", title: "Gamma alpha", words: 50, lang: "de" });
    e.createObject("Doc", { id: "d4", title: "Delta" });
    e.createObject("Person", { id: "ann" });
    e.createObject("Person", { id: "bob" });
    e.link("cites", "Doc:d1", "Doc:d2");
    e.link("cites", "Doc:d2", "Doc:d3");
    e.link("cites", "Doc:d3", "Doc:d4");
    e.link("cites", "Doc:d1", "Doc:d3");
    e.link("authored_by", "Doc:d1", "Person:ann");
    e.link("authored_by", "Doc:d2", "Person:ann");
    e.link("authored_by", "Doc:d3", "Person:bob");
    return e;
  }

  it("rejects malformed where conditions instead of matching everything", () => {
    const e = seeded();
    expect(() => e.search({ type: "Doc", where: { lang: { equals: "en" } as never } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { lang: {} } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { lang: ["en"] as never } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { lang: { in: "en" } as never } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { title: { contains: { x: 1 } } as never } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { words: { gt: [1] } as never } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", where: { words: { lt: null } as never } })).toThrow(OntologyValidationError);
  });

  it("searches with conditions, ordering and paging", () => {
    const e = seeded();
    expect(e.search({ type: "Doc", where: { lang: "en" } }).items.map((o) => o.id)).toEqual(["d1", "d2"]);
    expect(e.search({ type: "Doc", where: { title: { contains: "ALPHA" } } }).items.map((o) => o.id)).toEqual(["d1", "d3"]);
    expect(e.search({ type: "Doc", where: { words: { gte: 100 } } }).items.map((o) => o.id)).toEqual(["d1", "d2"]);
    expect(e.search({ type: "Doc", where: { words: { lt: 100 } } }).items.map((o) => o.id)).toEqual(["d3"]);
    expect(e.search({ type: "Doc", where: { lang: { in: ["de", "fr"] } } }).items.map((o) => o.id)).toEqual(["d3"]);
    expect(e.search({ type: "Doc", where: { lang: { ne: "en" } } }).items.map((o) => o.id)).toEqual(["d3", "d4"]);
    const page = e.search({ type: "Doc", orderBy: { property: "words", direction: "desc" }, limit: 2, offset: 1 });
    expect(page.total).toBe(4);
    expect(page.items.map((o) => o.id)).toEqual(["d1", "d3"]);
    e.updateObject("Doc:d4", { words: null });
    expect(e.search({ type: "Doc", orderBy: { property: "words", direction: "desc" } }).items.map((o) => o.id).at(-1)).toBe("d4");
    expect(e.search({ type: "Doc", orderBy: { property: "words" } }).items.map((o) => o.id).at(-1)).toBe("d4");
    expect(() => e.search({ type: "Doc", where: { nope: 1 } })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", limit: NaN })).toThrow(OntologyValidationError);
    expect(() => e.search({ type: "Doc", offset: Infinity })).toThrow(OntologyValidationError);
    expect(e.search({ type: "Doc", limit: 1.9 }).items).toHaveLength(1);
  });

  it("clamps search paging: limit floor of 1, negative offset to 0, offset past the end", () => {
    const e = seeded();
    expect(e.search({ type: "Doc", limit: 0 }).items.map((o) => o.id)).toEqual(["d1"]);
    expect(e.search({ type: "Doc", limit: -5 }).items).toHaveLength(1);
    expect(e.search({ type: "Doc", offset: -3, limit: 2 }).items.map((o) => o.id)).toEqual(["d1", "d2"]);
    expect(e.search({ type: "Doc", offset: 1.9, limit: 1 }).items.map((o) => o.id)).toEqual(["d2"]);
    const past = e.search({ type: "Doc", offset: 99 });
    expect(past.items).toEqual([]);
    expect(past.total).toBe(4);
  });

  it("rejects an invalid neighbour direction or non-finite traversal depth", () => {
    const e = seeded();
    const ref = e.search({ type: "Doc" }).items[0];
    const r = `Doc:${ref.id}`;
    expect(() => e.neighbours(r, { direction: "up" as never })).toThrow(/direction/);
    expect(() => e.neighbours(r, { linkType: "" })).toThrow();
    expect(() => e.traverse(r, { maxDepth: NaN })).toThrow(/maxDepth/);
    expect(() => e.paths(r, r, { maxDepth: Infinity })).toThrow(/maxDepth/);
    expect(() => e.traverse(r, { linkTypes: ["nope"] })).toThrow();
    expect(() => e.paths(r, r, { linkTypes: ["nope"] })).toThrow();
  });

  it("rejects a missing traversal start or bad direction even when maxDepth is 0", () => {
    const e = seeded();
    const r = `Doc:${e.search({ type: "Doc" }).items[0].id}`;
    expect(() => e.traverse("Doc:missing", { maxDepth: 0 })).toThrow(/does not exist/);
    expect(() => e.traverse(r, { direction: "up" as never, maxDepth: 0 })).toThrow(/direction/);
    expect(e.traverse(r, { maxDepth: 0 })).toEqual([]);
  });

  it("rejects an unknown orderBy direction instead of silently sorting ascending", () => {
    const e = seeded();
    expect(() => e.search({ type: "Doc", orderBy: { property: "title", direction: "up" as never } })).toThrow(/direction/);
  });

  it("breaks orderBy ties by id in both directions", () => {
    const e = graph();
    // canonically equivalent but not ===, so localeCompare ties
    e.createObject("Doc", { id: "b", title: "\u00e9" });
    e.createObject("Doc", { id: "a", title: "e\u0301" });
    for (const direction of ["asc", "desc"] as const) {
      expect(e.search({ type: "Doc", orderBy: { property: "title", direction } }).items.map((o) => o.id)).toEqual(["a", "b"]);
    }
  });

  it("lists neighbours by direction and link type", () => {
    const e = seeded();
    expect(e.neighbours("Doc:d1", { linkType: "cites", direction: "out" }).map((n) => n.object.id)).toEqual(["d2", "d3"]);
    expect(e.neighbours("Doc:d3", { linkType: "cites", direction: "in" }).map((n) => n.object.id)).toEqual(["d1", "d2"]);
    expect(e.neighbours("Person:ann").map((n) => n.object.id).sort()).toEqual(["d1", "d2"]);
  });

  it("traverses breadth-first within a depth limit", () => {
    const e = seeded();
    const hits = e.traverse("Doc:d1", { linkTypes: ["cites"], direction: "out", maxDepth: 1 });
    expect(hits.map((h) => [h.object.id, h.depth])).toEqual([["d2", 1], ["d3", 1]]);
    const deep = e.traverse("Doc:d1", { linkTypes: ["cites"], direction: "out", maxDepth: 5 });
    expect(deep.find((h) => h.object.id === "d4")).toMatchObject({ depth: 2, path: ["Doc:d1", "Doc:d3", "Doc:d4"] });
    const viaAuthor = e.traverse("Doc:d1", { linkTypes: ["authored_by"], maxDepth: 2 });
    expect(viaAuthor.map((h) => h.object.id)).toEqual(["ann", "d2"]);
  });

  it("traverses and finds paths safely over cycles and self-loops", () => {
    const e = graph();
    for (const id of ["a", "b", "c"]) e.createObject("Doc", { id, title: id });
    e.link("cites", "Doc:a", "Doc:b");
    e.link("cites", "Doc:b", "Doc:c");
    e.link("cites", "Doc:c", "Doc:a");
    e.link("cites", "Doc:b", "Doc:b");
    const hits = e.traverse("Doc:a", { linkTypes: ["cites"], direction: "out", maxDepth: 10 });
    expect(hits.map((h) => h.object.id).sort()).toEqual(["b", "c"]);
    expect(hits.find((h) => h.object.id === "c")?.depth).toBe(2);
    const paths = e.paths("Doc:a", "Doc:c", { linkTypes: ["cites"], maxDepth: 6 });
    expect(paths).toEqual([["Doc:a", "Doc:b", "Doc:c"], ["Doc:a", "Doc:c"]].sort((x, y) => x.length - y.length));
    for (const p of paths) expect(new Set(p).size).toBe(p.length);
  });

  it("caps traverse and paths depth at MAX_TRAVERSAL_DEPTH on a long chain", () => {
    const e = graph();
    const ids = Array.from({ length: 12 }, (_, i) => `n${i}`);
    for (const id of ids) e.createObject("Doc", { id, title: id });
    for (let i = 0; i < 11; i++) e.link("cites", `Doc:${ids[i]}`, `Doc:${ids[i + 1]}`);
    const hits = e.traverse("Doc:n0", { linkTypes: ["cites"], direction: "out", maxDepth: 100 });
    expect(Math.max(...hits.map((h) => h.depth))).toBe(MAX_TRAVERSAL_DEPTH);
    expect(hits).toHaveLength(MAX_TRAVERSAL_DEPTH);
    expect(e.paths("Doc:n0", "Doc:n8", { linkTypes: ["cites"], maxDepth: 100 })).toHaveLength(1);
    expect(e.paths("Doc:n0", "Doc:n9", { linkTypes: ["cites"], maxDepth: 100 })).toEqual([]);
  });

  it("floors a fractional traverse maxDepth and treats a negative one as no hops", () => {
    const e = seeded();
    const opts = { linkTypes: ["cites"], direction: "out" as const };
    expect(e.traverse("Doc:d1", { ...opts, maxDepth: 1.9 }).map((h) => h.depth)).toEqual([1, 1]);
    expect(e.traverse("Doc:d1", { ...opts, maxDepth: 0.5 })).toEqual([]);
    expect(e.traverse("Doc:d1", { ...opts, maxDepth: -3 })).toEqual([]);
  });

  it("finds multi-hop paths, shortest first, bounded by depth", () => {
    const e = seeded();
    expect(e.paths("Doc:d1", "Doc:d4", { linkTypes: ["cites"], maxDepth: 2 })).toEqual([["Doc:d1", "Doc:d3", "Doc:d4"]]);
    // a fractional depth budget is rounded down, matching traverse (2.5 hops allows 2, not 3)
    expect(e.paths("Doc:d1", "Doc:d4", { linkTypes: ["cites"], maxDepth: 1.5 })).toEqual([]);
    const all = e.paths("Doc:d1", "Doc:d4", { linkTypes: ["cites"], maxDepth: 3 });
    expect(all[0]).toEqual(["Doc:d1", "Doc:d3", "Doc:d4"]);
    expect(all).toContainEqual(["Doc:d1", "Doc:d2", "Doc:d3", "Doc:d4"]);
    expect(e.paths("Doc:d1", "Person:bob", { maxDepth: 2 })).toEqual([["Doc:d1", "Doc:d3", "Person:bob"]]);
  });

  it("keeps the shortest paths when the result cap is hit", () => {
    const e = graph();
    const ids = ["s", "a", "b", "c", "d", "e", "t"];
    for (const id of ids) e.createObject("Doc", { id, title: id });
    const mids = ["a", "b", "c", "d", "e"];
    for (const x of mids) for (const y of mids) if (x !== y) e.link("cites", `Doc:${x}`, `Doc:${y}`);
    for (const x of mids) { e.link("cites", "Doc:s", `Doc:${x}`); e.link("cites", `Doc:${x}`, "Doc:t"); }
    e.link("cites", "Doc:s", "Doc:t"); // created last, so a plain DFS would reach it after the cap
    const all = e.paths("Doc:s", "Doc:t", { maxDepth: 7 });
    expect(all).toHaveLength(100);
    expect(all[0]).toEqual(["Doc:s", "Doc:t"]);
    expect(all.map((p) => p.length)).toEqual([...all.map((p) => p.length)].sort((a, b) => a - b));
  });

  it("aggregate over an empty match returns a single zero-count row and rejects unknown where keys", () => {
    const e = seeded();
    expect(e.aggregate("doc_count", { where: { lang: "xx" } })).toEqual([{ group: null, count: 0, value: 0 }]);
    expect(e.metricValue("avg_words", { lang: "xx" })).toBeNull();
    expect(() => e.aggregate("doc_count", { where: { nope: "x" } })).toThrow(/not a property/);
  });

  it("aggregates governed metrics overall, by property and by link", () => {
    const e = seeded();
    expect(e.metricValue("doc_count")).toBe(4);
    expect(e.metricValue("avg_words")).toBe(150);
    expect(e.metricValue("total_words")).toBe(450);
    expect(e.metricValue("max_words", { lang: "en" })).toBe(300);
    expect(e.aggregate("avg_words", { groupBy: { property: "lang" } })).toEqual([
      { group: "de", count: 1, value: 50 },
      { group: "en", count: 2, value: 200 },
      { group: null, count: 1, value: null },
    ]);
    expect(e.aggregate("total_words", { groupBy: { linkType: "authored_by" } })).toEqual([
      { group: "Person:ann", count: 2, value: 400 },
      { group: "Person:bob", count: 1, value: 50 },
      { group: null, count: 1, value: 0 },
    ]);
    expect(() => e.aggregate("nope")).toThrow(/not registered/);
    expect(() => e.aggregate("doc_count", { groupBy: {} as never })).toThrow(/groupBy/);
  });
});

describe("lineage graph", () => {
  it("records object- and field-level edges and answers impact and provenance", () => {
    const l = new LineageGraph(clock);
    l.addEdge("source:upload", "Document", "ingest");
    l.addEdge("Document", "Chunk", "chunking");
    l.addEdge("Chunk.text", "Memory.content", "extract");
    l.addEdge("Chunk", "Chunk.text", "field");
    l.addEdge("Memory.content", "agent:recall", "retrieval");
    l.addEdge("Document", "Chunk", "chunking"); // duplicate ignored
    expect(l.all()).toHaveLength(5);
    expect(l.all()[0]!.recordedAt).toBe("2026-12-20T00:00:00.000Z");
    expect(l.impact("source:upload").map((i) => [i.node, i.depth])).toEqual([
      ["Document", 1],
      ["Chunk", 2],
      ["Chunk.text", 3],
      ["Memory.content", 4],
      ["agent:recall", 5],
    ]);
    expect(l.impact("source:upload", 2).map((i) => i.node)).toEqual(["Document", "Chunk"]);
    expect(l.provenance("agent:recall").map((i) => i.node)).toEqual(["Memory.content", "Chunk.text", "Chunk", "Document", "source:upload"]);
    expect(() => l.addEdge("A", "A", "x")).toThrow(/itself/);
    expect(Object.isFrozen(l.all()[0])).toBe(true);
  });
});

describe("persistence", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("rolls back in-memory state and audit when the store fails to save", () => {
    const base = graph();
    let fail = false;
    const inner = new MemoryOntologyStore();
    const store = { load: () => inner.load(), save: (snap: Parameters<typeof inner.save>[0]) => { if (fail) throw new Error("disk full"); inner.save(snap); } };
    const e = new OntologyEngine(base.registry, { store, clock });
    e.createObject("Doc", { id: "d1", title: "One" });
    fail = true;
    expect(() => e.createObject("Doc", { id: "d2", title: "Two" })).toThrow(/disk full/);
    expect(e.getObject("Doc:d2")).toBeUndefined();
    expect(() => e.appendAudit({ actorId: "a", action: "x", outcome: "committed", target: "Doc:d1", payloadHash: "h", changes: [] })).toThrow(/disk full/);
    fail = false;
    expect(e.auditLog()).toHaveLength(0);
    e.createObject("Doc", { id: "d2", title: "Two" });
    expect(e.getObject("Doc:d2")).toBeDefined();
  });

  it("round-trips objects, links, lineage and audit through a JSON file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ontology-"));
    dirs.push(dir);
    const path = join(dir, "nested", "ontology.json");
    const e = graph();
    const first = new OntologyEngine(e.registry, { store: new JsonFileOntologyStore(path), clock });
    first.createObject("Doc", { id: "d1", title: "x", words: 5 });
    first.createObject("Doc", { id: "d2", title: "y", words: 7 });
    first.link("cites", "Doc:d1", "Doc:d2");
    first.lineage.addEdge("source:a", "Doc", "ingest");
    first.appendAudit({ actorId: "u1", action: "test", outcome: "committed", target: "Doc:d1", payloadHash: "0".repeat(64), changes: [] });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600); // POSIX modes are not reported on Windows

    const second = new OntologyEngine(e.registry, { store: new JsonFileOntologyStore(path), clock });
    expect(second.getObject("Doc:d2")?.properties.words).toBe(7);
    expect(second.neighbours("Doc:d1", { direction: "out" }).map((n) => n.object.id)).toEqual(["d2"]);
    expect(second.lineage.impact("source:a").map((i) => i.node)).toEqual(["Doc"]);
    expect(second.auditLog()).toHaveLength(1);
    expect(second.metricValue("total_words")).toBe(12);
    expect(JSON.parse(readFileSync(path, "utf8")).format).toBe("eidetic.ontology/v1");
  });

  it("refuses to open a snapshot whose audit chain was edited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ontology-"));
    dirs.push(dir);
    const path = join(dir, "ontology.json");
    const e = graph();
    const store = new JsonFileOntologyStore(path);
    const first = new OntologyEngine(e.registry, { store, clock });
    first.appendAudit({ actorId: "u1", action: "a", outcome: "committed", target: null, payloadHash: "x", changes: [] });
    first.appendAudit({ actorId: "u1", action: "b", outcome: "committed", target: null, payloadHash: "y", changes: [] });
    const snap = store.load();
    snap.audit[0]!.actorId = "someone-else";
    store.save(snap);
    expect(() => new OntologyEngine(e.registry, { store, clock })).toThrow(/broken at seq 1/);
  });

  it("rejects a file in an unknown format", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ontology-"));
    dirs.push(dir);
    const path = join(dir, "ontology.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path, JSON.stringify({ format: "other" }));
    expect(() => new JsonFileOntologyStore(path).load()).toThrow(/unsupported/);
  });
});

describe("ontology engine refs, clearing and metric edge cases", () => {
  it("parses Type:id references and rejects malformed ones", () => {
    expect(ref("Doc", 7)).toBe("Doc:7");
    expect(parseRef("Doc:d1")).toEqual({ type: "Doc", id: "d1" });
    expect(parseRef("Doc:a:b")).toEqual({ type: "Doc", id: "a:b" });
    for (const bad of ["", "Doc", ":d1", "Doc:"]) expect(() => parseRef(bad)).toThrow(OntologyValidationError);
  });

  it("clears an optional property with null but keeps the rest", () => {
    const e = graph();
    e.createObject("Doc", { id: "d1", title: "One", words: 10, lang: "en" });
    const u = e.updateObject("Doc:d1", { lang: null });
    expect(u.properties).toEqual({ id: "d1", title: "One", words: 10 });
    expect(u.revision).toBe(2);
  });

  it("computes age_days from a timestamp and ignores non-string values", () => {
    const e = graph();
    e.registry.registerObjectType({ name: "Note", primaryKey: "id", properties: { id: { type: "string", required: true }, at: { type: "datetime" } } });
    e.registry.registerMetric({ name: "note_age", objectType: "Note", aggregation: "avg", property: "at", transform: "age_days" });
    expect(e.metricValue("note_age")).toBeNull();
    e.createObject("Note", { id: "n1", at: "2026-12-10T00:00:00Z" });
    e.createObject("Note", { id: "n2", at: "2026-12-18T00:00:00Z" });
    e.createObject("Note", { id: "n3" });
    expect(e.metricValue("note_age")).toBeCloseTo(6);
  });

  it("skips unparseable dates and non-finite numbers instead of poisoning an aggregate", () => {
    const e = graph();
    const compute = (e as unknown as { compute: (m: unknown, o: unknown[], now: number) => number | null }).compute.bind(e);
    const day = 86_400_000;
    const dates = [{ properties: { at: "not a date" } }, { properties: { at: new Date(0).toISOString() } }];
    expect(compute({ aggregation: "avg", property: "at", transform: "age_days" }, dates, 2 * day)).toBeCloseTo(2);
    const nums = [{ properties: { words: Number.NaN } }, { properties: { words: Infinity } }, { properties: { words: 4 } }];
    expect(compute({ aggregation: "sum", property: "words" }, nums, 0)).toBe(4);
    expect(compute({ aggregation: "max", property: "words" }, nums, 0)).toBe(4);
  });

  it("computes min/max over very large object sets without exceeding the argument limit", () => {
    const e = graph();
    const objs = Array.from({ length: 300_000 }, (_, i) => ({ properties: { words: i } })) as never[];
    const compute = (e as unknown as { compute: (m: unknown, o: unknown[], now: number) => number | null }).compute.bind(e);
    expect(compute({ aggregation: "max", property: "words" }, objs, 0)).toBe(299_999);
    expect(compute({ aggregation: "min", property: "words" }, objs, 0)).toBe(0);
  });

  it("returns null for avg/max over no values, 0 for sum, and null for a zero-denominator ratio", () => {
    const e = graph();
    e.registry.registerMetric({ name: "words_per_doc", objectType: "Doc", aggregation: "ratio", numerator: "words", denominator: "words" });
    expect(e.metricValue("avg_words")).toBeNull();
    expect(e.metricValue("max_words")).toBeNull();
    expect(e.metricValue("total_words")).toBe(0);
    expect(e.metricValue("words_per_doc")).toBeNull();
    e.createObject("Doc", { id: "d1", title: "One" });
    expect(e.metricValue("words_per_doc")).toBeNull();
    e.updateObject("Doc:d1", { words: 5 });
    expect(e.metricValue("words_per_doc")).toBe(1);
  });
});

describe("audit append durability", () => {
  it("drops the audit entry and keeps the chain valid when the store fails to save", () => {
    let fail = false;
    const inner = new MemoryOntologyStore();
    const store = {
      load: () => inner.load(),
      save: (s: Parameters<typeof inner.save>[0]) => {
        if (fail) throw new Error("disk full");
        inner.save(s);
      },
    };
    const r = new OntologyRegistry(clock);
    const e = new OntologyEngine(r, { clock, store });
    const core = { actorId: "a", action: "x", outcome: "committed" as const, target: "Doc:1", payloadHash: "h", changes: [] };
    e.appendAudit(core);
    fail = true;
    expect(() => e.appendAudit(core)).toThrow("disk full");
    expect(e.auditLog()).toHaveLength(1);
    expect(e.verifyAudit()).toEqual({ ok: true });
    fail = false;
    expect(e.appendAudit(core).seq).toBe(2);
    expect(e.verifyAudit()).toEqual({ ok: true });
  });
});

describe("neighbours input validation", () => {
  it("rejects unknown objects, unknown link types and bad directions", () => {
    const e = graph();
    e.createObject("Doc", { id: "d1", title: "A" });
    expect(() => e.neighbours("Doc:nope")).toThrow(OntologyValidationError);
    expect(() => e.neighbours("Doc:d1", { linkType: "nope" })).toThrow();
    expect(() => e.neighbours("Doc:d1", { direction: "sideways" as never })).toThrow(OntologyValidationError);
    expect(e.neighbours("Doc:d1")).toEqual([]);
  });
});

describe("search ordering and paging", () => {
  it("sorts missing values last, pages deterministically and clamps limits", () => {
    const e = graph();
    e.createObject("Doc", { id: "a", title: "A", words: 5 });
    e.createObject("Doc", { id: "b", title: "B" });
    e.createObject("Doc", { id: "c", title: "C", words: 9 });
    const asc = e.search({ type: "Doc", orderBy: { property: "words" } });
    expect(asc.items.map((o) => o.id)).toEqual(["a", "c", "b"]);
    const desc = e.search({ type: "Doc", orderBy: { property: "words", direction: "desc" } });
    expect(desc.items.map((o) => o.id)).toEqual(["c", "a", "b"]);
    const page = e.search({ type: "Doc", orderBy: { property: "words" }, offset: 1, limit: 1 });
    expect(page.total).toBe(3);
    expect(page.items.map((o) => o.id)).toEqual(["c"]);
    expect(e.search({ type: "Doc", limit: 0 }).items).toHaveLength(1);
    expect(e.search({ type: "Doc", offset: -5 }).items).toHaveLength(3);
    expect(e.search({ type: "Doc", offset: 10 }).items).toEqual([]);
  });
});
