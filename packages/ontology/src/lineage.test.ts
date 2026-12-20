// © Infinitum Corporation®. All rights reserved.
// LineageGraph: edge validation, dedupe, traversal (impact/provenance), cycles, depth limit, truncate.

import { describe, expect, it } from "vitest";
import { LineageGraph } from "./lineage.js";

const clock = () => new Date("2026-12-20T00:00:00Z");

function graph(): LineageGraph {
  const g = new LineageGraph(clock);
  g.addEdge("source:a", "Memory:1", "ingest");
  g.addEdge("Memory:1", "Memory.content", "extract");
  g.addEdge("Memory.content", "metric:m", "count");
  g.addEdge("Memory.content", "agent:x", "read");
  return g;
}

describe("LineageGraph", () => {
  it("rejects empty fields and self-edges", () => {
    const g = new LineageGraph(clock);
    expect(() => g.addEdge("", "b", "t")).toThrow(/needs from/);
    expect(() => g.addEdge("a", "b", "")).toThrow(/needs from/);
    expect(() => g.addEdge("a", "a", "t")).toThrow(/itself/);
  });

  it("dedupes identical edges and returns the original", () => {
    const g = new LineageGraph(clock);
    const first = g.addEdge("a", "b", "t");
    expect(g.addEdge("a", "b", "t")).toBe(first);
    g.addEdge("a", "b", "other");
    expect(g.all()).toHaveLength(2);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.recordedAt).toBe("2026-12-20T00:00:00.000Z");
  });

  it("computes impact nearest-first with depth and via", () => {
    const impact = graph().impact("source:a");
    expect(impact.map((i) => [i.node, i.depth])).toEqual([
      ["Memory:1", 1],
      ["Memory.content", 2],
      ["metric:m", 3],
      ["agent:x", 3],
    ]);
    expect(impact[0]!.via).toBe("ingest");
  });

  it("computes provenance upstream", () => {
    expect(graph().provenance("metric:m").map((i) => i.node)).toEqual(["Memory.content", "Memory:1", "source:a"]);
  });

  it("honours maxDepth", () => {
    expect(graph().impact("source:a", 1).map((i) => i.node)).toEqual(["Memory:1"]);
    expect(graph().impact("source:a", 0)).toEqual([]);
  });

  it("terminates on cycles and never reports the start node", () => {
    const g = new LineageGraph(clock);
    g.addEdge("a", "b", "t");
    g.addEdge("b", "c", "t");
    g.addEdge("c", "a", "t");
    expect(g.impact("a").map((i) => i.node)).toEqual(["b", "c"]);
  });

  it("truncate rolls back later edges and allows re-adding them", () => {
    const g = graph();
    g.truncate(2);
    expect(g.all()).toHaveLength(2);
    expect(g.downstream("Memory.content")).toEqual([]);
    g.addEdge("Memory.content", "metric:m", "count");
    expect(g.all()).toHaveLength(3);
  });

  it("seeds from initial edges without duplicates", () => {
    const seed = graph().all();
    const g = new LineageGraph(clock, [...seed, ...seed]);
    expect(g.all()).toHaveLength(seed.length);
  });
});
