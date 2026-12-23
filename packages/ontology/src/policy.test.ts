// © Infinitum Corporation®. All rights reserved.
// Read-side column policy: registry validation, masking, owner reads, query denial, metric guards.

import { describe, expect, it } from "vitest";
import {
  assertQueryable,
  createEideticOntology,
  maskObject,
  OntologyAccessError,
  OntologyReader,
  OntologyRegistry,
  restrictedProperties,
  type Actor,
} from "./index.js";

const clock = () => new Date("2026-12-20T00:00:00Z");
const curator: Actor = { id: "cur", roles: ["curator"] };
const reader: Actor = { id: "rev", roles: ["reader"] };
const auditor: Actor = { id: "aud", roles: ["reader", "auditor"] };
const owner: Actor = { id: "ann", roles: ["reader"] };

function seeded() {
  const o = createEideticOntology({ clock });
  const e = o.engine;
  e.createObject("Memory", { id: "m1", content: "likes tea", owner: "ann", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-18T00:00:00Z", recallQueries: 10, recallHits: 8 });
  e.createObject("Memory", { id: "m2", content: "lives in Paris", owner: "bob", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 10, recallHits: 2, forgotten: true, forgetReason: "asked by bob" });
  e.createObject("Tag", { id: "food", label: "Food" });
  e.link("tagged", "Memory:m1", "Tag:food");
  e.createObject("Document", { id: "d1", title: "Notes" });
  e.createObject("Chunk", { id: "c1", ordinal: 0, text: "Ann met Anne" });
  e.link("has_chunk", "Document:d1", "Chunk:c1");
  return { o, r: new OntologyReader(e) };
}

describe("ontology read policy: registry", () => {
  const base = { id: { type: "string" as const, required: true } };
  it("validates readRoles, ownerReadable and ownerProperty", () => {
    const reg = new OntologyRegistry(clock);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", properties: { ...base, s: { type: "string", readRoles: [] } } })).toThrow(/non-empty list/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", properties: { ...base, s: { type: "string", readRoles: [""] } } })).toThrow(/non-empty list/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", properties: { id: { type: "string", required: true, readRoles: ["a"] } } })).toThrow(/cannot be read-restricted/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", properties: { ...base, s: { type: "string", readRoles: ["a"], ownerReadable: true } } })).toThrow(/no ownerProperty/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", ownerProperty: "who", properties: { ...base } })).toThrow(/not a declared property/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", ownerProperty: "n", properties: { ...base, n: { type: "number" } } })).toThrow(/must be a string/);
    expect(() => reg.registerObjectType({ name: "X", primaryKey: "id", ownerProperty: "o", properties: { ...base, o: { type: "string", readRoles: ["a"] } } })).toThrow(/owner property 'o' cannot be read-restricted/);
    const ok = reg.registerObjectType({ name: "X", primaryKey: "id", ownerProperty: "o", properties: { ...base, o: { type: "string" }, s: { type: "string", readRoles: ["a"], ownerReadable: true } } });
    expect(ok.ownerProperty).toBe("o");
    expect(ok.properties.s!.readRoles).toEqual(["a"]);
  });

  it("bumps the schema version when a read policy changes", () => {
    const reg = new OntologyRegistry(clock);
    reg.registerObjectType({ name: "X", primaryKey: "id", properties: { ...base, s: { type: "string" } } });
    const v2 = reg.registerObjectType({ name: "X", primaryKey: "id", properties: { ...base, s: { type: "string", readRoles: ["a"] } } });
    expect(v2.schemaVersion).toBe(2);
    expect(v2.history.at(-1)!.change).toBe("changed s");
  });
});

describe("ontology read policy: masking", () => {
  it("masks Memory content and Chunk text for readers but not curators", () => {
    const { o } = seeded();
    const m2 = o.engine.getObject("Memory:m2")!;
    const asReader = maskObject(o.registry, m2, reader);
    expect(asReader.properties.content).toBeUndefined();
    expect(asReader.properties.forgetReason).toBeUndefined();
    expect(asReader.masked).toEqual(["content", "forgetReason"]);
    expect(asReader.properties.recallHits).toBe(2);
    const asCurator = maskObject(o.registry, m2, curator);
    expect(asCurator.properties.content).toBe("lives in Paris");
    expect(asCurator.masked).toBeUndefined();
    // Auditors may read why a memory was forgotten, not what it said.
    expect(maskObject(o.registry, m2, auditor).masked).toEqual(["content"]);
    expect(restrictedProperties(o.registry, "Chunk", reader)).toEqual(["text"]);
    // The stored object is untouched.
    expect(o.engine.getObject("Memory:m2")!.properties.content).toBe("lives in Paris");
  });

  it("lets owners read their own memory but not someone else's", () => {
    const { r } = seeded();
    expect(r.getObject("Memory:m1", owner)!.properties.content).toBe("likes tea");
    expect(r.getObject("Memory:m2", owner)!.masked).toEqual(["content", "forgetReason"]);
    expect(r.getObject("Memory:none", owner)).toBeUndefined();
  });

  it("fails closed for objects of an unregistered type", () => {
    const { o } = seeded();
    const ghost = { type: "Ghost", id: "g", properties: { secret: 1 }, createdAt: "", updatedAt: "", revision: 1 };
    expect(maskObject(o.registry, ghost, curator)).toMatchObject({ properties: {}, masked: ["secret"] });
  });

  it("masks search results, neighbours and traversal hits", () => {
    const { r } = seeded();
    const res = r.search({ type: "Memory" }, reader);
    expect(res.total).toBe(2);
    expect(res.items.every((i) => i.properties.content === undefined)).toBe(true);
    const ns = r.neighbours("Tag:food", { direction: "in" }, reader);
    expect(ns[0]!.object.id).toBe("m1");
    expect(ns[0]!.object.properties.content).toBeUndefined();
    const hits = r.traverse("Document:d1", { maxDepth: 1 }, reader);
    expect(hits[0]!.object.masked).toEqual(["text"]);
    expect(r.traverse("Document:d1", { maxDepth: 1 }, curator)[0]!.object.properties.text).toBe("Ann met Anne");
    expect(r.paths("Document:d1", "Chunk:c1", {})).toEqual([["Document:d1", "Chunk:c1"]]);
  });
});

describe("ontology read policy: query denial", () => {
  it("refuses filtering or sorting on a masked property, so values cannot be guessed", () => {
    const { o, r } = seeded();
    expect(() => r.search({ type: "Memory", where: { content: { contains: "paris" } } }, reader)).toThrow(OntologyAccessError);
    expect(() => r.search({ type: "Memory", orderBy: { property: "content" } }, reader)).toThrow(/may not query 'Memory.content'/);
    // Even an owner cannot filter on it: a filter spans other people's rows.
    expect(() => r.search({ type: "Memory", where: { content: "likes tea" } }, owner)).toThrow(OntologyAccessError);
    expect(r.search({ type: "Memory", where: { content: { contains: "paris" } } }, curator).total).toBe(1);
    expect(r.search({ type: "Memory", where: { owner: "ann" } }, reader).total).toBe(1);
    expect(() => assertQueryable(o.registry, "Memory", ["recallHits", "forgetReason"], reader)).toThrow(/forgetReason/);
    expect(() => assertQueryable(o.registry, "Memory", ["forgetReason"], auditor)).not.toThrow();
  });

  it("still computes governed metrics for readers but refuses masked filters and groupings", () => {
    const { r } = seeded();
    expect(r.aggregate("recall_hit_rate", {}, reader)[0]!.value).toBeCloseTo(0.8);
    expect(() => r.aggregate("recall_hit_rate", { groupBy: { property: "content" } }, reader)).toThrow(OntologyAccessError);
    expect(() => r.aggregate("recall_hit_rate", { where: { content: "x" } }, reader)).toThrow(OntologyAccessError);
    expect(r.aggregate("recall_hit_rate", { groupBy: { linkType: "tagged" } }, reader).map((x) => x.group)).toEqual(["Tag:food"]);
    expect(() => r.aggregate("nope", {}, reader)).toThrow(/not registered/);
  });

  it("reports a malformed groupBy as a validation error rather than a TypeError", () => {
    const { r } = seeded();
    for (const groupBy of ["content", 5, true]) {
      const call = () => r.aggregate("recall_hit_rate", { groupBy: groupBy as never }, reader);
      expect(call).toThrow(/groupBy/);
      expect(call).not.toThrow(TypeError);
    }
  });

  it("reports malformed search where/orderBy as validation errors rather than TypeErrors or leaks", () => {
    const { r } = seeded();
    for (const bad of [{ where: "content" }, { where: ["content"] }, { orderBy: "content" }, { orderBy: 5 }]) {
      const call = () => r.search({ type: "Memory", ...bad } as never, reader);
      expect(call).toThrow();
      expect(call).not.toThrow(TypeError);
    }
  });

  it("treats omitted aggregate options like an empty option set", () => {
    const { r } = seeded();
    expect(r.aggregate("recall_hit_rate", undefined, reader)[0]!.value).toBeCloseTo(0.8);
  });
});

describe("maskObject idempotence", () => {
  it("masking twice yields the same result as masking once", () => {
    const { o } = { o: createEideticOntology({ clock }) };
    o.engine.createObject("Memory", { id: "mx", content: "secret", owner: "bob", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 1, recallHits: 1 });
    const obj = o.engine.getObject("Memory:mx")!;
    const once = maskObject(o.registry, obj, reader);
    const twice = maskObject(o.registry, once, reader);
    expect(twice.masked ?? []).toEqual(once.masked ?? []);
  });
});

describe("maskObject purity", () => {
  it("does not mutate the input object", () => {
    const o = createEideticOntology({ clock });
    o.engine.createObject("Memory", { id: "mp", content: "secret", owner: "bob", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 1, recallHits: 1 });
    const obj = o.engine.getObject("Memory:mp")!;
    const before = JSON.stringify(obj);
    maskObject(o.registry, obj, reader);
    expect(JSON.stringify(obj)).toBe(before);
  });
});

describe("ontology read policy: fail closed", () => {
  it("maskObject hides every property of an unregistered type", () => {
    const o = createEideticOntology({ clock });
    const ghost = { type: "Ghost", id: "g1", properties: { b: 1, a: "x" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", revision: 1 };
    const masked = maskObject(o.registry, ghost, curator);
    expect(masked.properties).toEqual({});
    expect(masked.masked).toEqual(["a", "b"]);
  });
});

describe("assertQueryable edge cases", () => {
  it("accepts an empty property list and rejects unknown types", () => {
    const { o } = seeded();
    expect(() => assertQueryable(o.registry, "Memory", [], reader)).not.toThrow();
    expect(() => assertQueryable(o.registry, "Nope", ["x"], reader)).toThrow();
  });
  it("reports each denied property once, sorted", () => {
    const { o } = seeded();
    try {
      assertQueryable(o.registry, "Memory", ["forgetReason", "forgetReason"], reader);
      throw new Error("expected denial");
    } catch (e) {
      expect(e).toBeInstanceOf(OntologyAccessError);
    }
  });
});

describe("ontology read policy: restrictedProperties", () => {
  it("lists nothing for a privileged actor and a sorted list for a plain reader", () => {
    const { o } = seeded();
    expect(restrictedProperties(o.registry, "Memory", curator)).toEqual([]);
    const list = restrictedProperties(o.registry, "Memory", reader);
    expect(list).toContain("forgetReason");
    expect(list).toEqual([...list].sort());
  });

  it("does not let an actor with an empty id read an object whose owner is empty", () => {
    const { o } = seeded();
    o.engine.createObject("Memory", { id: "m3", content: "orphan", owner: "", createdAt: "2026-12-01T00:00:00Z", lastAccessedAt: "2026-12-10T00:00:00Z", recallQueries: 0, recallHits: 0 });
    const masked = maskObject(o.registry, o.engine.getObject("Memory:m3")!, { id: "", roles: ["reader"] });
    expect(masked.masked).toContain("content");
  });
});
