// © Infinitum Corporation®. All rights reserved.
// Lineage graph traversal/dedup and ontology store persistence.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LineageGraph } from "./lineage.js";
import { emptySnapshot, JsonFileOntologyStore, MemoryOntologyStore } from "./store.js";

const clock = () => new Date("2026-12-20T00:00:00Z");

describe("LineageGraph", () => {
  it("rejects incomplete and self-referential edges", () => {
    const g = new LineageGraph(clock);
    expect(() => g.addEdge("", "b", "t")).toThrow(/needs from/);
    expect(() => g.addEdge("a", "a", "t")).toThrow(/itself/);
  });

  it("deduplicates identical edges and returns the original", () => {
    const g = new LineageGraph(clock);
    const first = g.addEdge("a", "b", "copy");
    const again = g.addEdge("a", "b", "copy");
    expect(again).toBe(first);
    g.addEdge("a", "b", "other");
    expect(g.all()).toHaveLength(2);
  });

  it("walks impact and provenance nearest-first and survives cycles", () => {
    const g = new LineageGraph(clock);
    g.addEdge("src", "Memory:1", "ingest");
    g.addEdge("Memory:1", "metric:m", "agg");
    g.addEdge("metric:m", "agent:a", "read");
    g.addEdge("agent:a", "src", "loop");
    expect(g.impact("src").map((e) => [e.node, e.depth])).toEqual([["Memory:1", 1], ["metric:m", 2], ["agent:a", 3]]);
    expect(g.impact("src", 1)).toHaveLength(1);
    expect(g.provenance("metric:m").map((e) => e.node)).toEqual(["Memory:1", "src", "agent:a"]);
  });

  it("reports diamond-shaped nodes once at their shallowest depth and handles unknown nodes", () => {
    const g = new LineageGraph(clock);
    g.addEdge("a", "b", "t1");
    g.addEdge("a", "c", "t2");
    g.addEdge("b", "d", "t3");
    g.addEdge("c", "d", "t4");
    g.addEdge("d", "e", "t5");
    const impact = g.impact("a");
    expect(impact.map((e) => [e.node, e.depth])).toEqual([["b", 1], ["c", 1], ["d", 2], ["e", 3]]);
    expect(impact.find((e) => e.node === "d")?.via).toBe("t3");
    expect(g.impact("a", 0)).toEqual([]);
    expect(g.impact("nope")).toEqual([]);
    expect(g.provenance("nope")).toEqual([]);
  });

  it("freezes edges and seeds from initial edges", () => {
    const seed = new LineageGraph(clock).addEdge("a", "b", "t");
    const g = new LineageGraph(clock, [seed, seed]);
    expect(g.all()).toHaveLength(1);
    expect(Object.isFrozen(g.all()[0])).toBe(true);
  });

  it("truncate drops later edges and lets them be re-added", () => {
    const g = new LineageGraph(clock);
    g.addEdge("a", "b", "t");
    g.addEdge("b", "c", "t");
    g.addEdge("c", "d", "t");
    g.truncate(1);
    expect(g.all().map((e) => e.to)).toEqual(["b"]);
    expect(g.impact("a").map((i) => i.node)).toEqual(["b"]);
    g.addEdge("b", "c", "t");
    expect(g.all()).toHaveLength(2);
    g.truncate(10);
    expect(g.all()).toHaveLength(2);
  });

  it("limits impact and provenance walks to maxDepth", () => {
    const g = new LineageGraph(clock);
    g.addEdge("a", "b", "t");
    g.addEdge("b", "c", "t");
    g.addEdge("c", "d", "t");
    expect(g.impact("a", 2).map((i) => i.node)).toEqual(["b", "c"]);
    expect(g.provenance("d", 1).map((i) => i.node)).toEqual(["c"]);
    expect(g.impact("a", 0)).toEqual([]);
  });
});

describe("ontology stores", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "onto-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("MemoryOntologyStore returns isolated copies", () => {
    const s = new MemoryOntologyStore();
    const snap = emptySnapshot();
    s.save(snap);
    snap.links.push({ id: "x", linkType: "t", source: "A:1", target: "B:1", createdAt: "" });
    expect(s.load().links).toHaveLength(0);
  });

  it("JsonFileOntologyStore starts empty, round-trips, and leaves no temp files", () => {
    const dir = tmp();
    const s = new JsonFileOntologyStore(join(dir, "nested", "onto.json"));
    expect(s.load()).toEqual(emptySnapshot());
    const snap = emptySnapshot();
    snap.lineage.push({ from: "a", to: "b", transformation: "t", recordedAt: "now" });
    s.save(snap);
    expect(s.load()).toEqual(snap);
    expect(readdirSync(join(dir, "nested"))).toEqual(["onto.json"]);
  });

  it("JsonFileOntologyStore rejects unknown formats and malformed snapshots", () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ format: "v0" }));
    expect(() => new JsonFileOntologyStore(bad).load()).toThrow(/unsupported/);
    writeFileSync(bad, JSON.stringify({ format: "eidetic.ontology/v1", objects: [], links: [], lineage: [] }));
    expect(() => new JsonFileOntologyStore(bad).load()).toThrow(/missing 'audit'/);
  });

  it("JsonFileOntologyStore reports truncated JSON and non-object snapshots with the file path", () => {
    const dir = tmp();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, '{"format":"eidetic.ont');
    expect(() => new JsonFileOntologyStore(bad).load()).toThrow(/bad\.json is not valid JSON/);
    for (const body of ["null", "[]", "42"]) {
      writeFileSync(bad, body);
      expect(() => new JsonFileOntologyStore(bad).load()).toThrow(/is not a JSON object/);
    }
  });

  it("JsonFileOntologyStore removes its temp file when the rename fails", () => {
    const dir = tmp();
    const target = join(dir, "onto.json");
    mkdirSync(target); // renaming a file over a directory fails
    expect(() => new JsonFileOntologyStore(target).save(emptySnapshot())).toThrow();
    expect(readdirSync(dir)).toEqual(["onto.json"]);
  });
});
