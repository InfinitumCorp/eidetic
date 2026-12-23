// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import { LineageGraph } from "./lineage.js";

const fixed = () => new Date("2026-01-01T00:00:00.000Z");

describe("LineageGraph", () => {
  it("rejects empty parts and self-edges", () => {
    const g = new LineageGraph(fixed);
    expect(() => g.addEdge("", "b", "t")).toThrow(/needs from, to and transformation/);
    expect(() => g.addEdge("a", "b", "")).toThrow(/needs from, to and transformation/);
    expect(() => g.addEdge("a", "a", "t")).toThrow(/itself/);
    expect(g.all()).toEqual([]);
  });

  it("dedupes identical edges and returns the original, frozen, edge", () => {
    const g = new LineageGraph(fixed);
    const first = g.addEdge("a", "b", "copy");
    const again = g.addEdge("a", "b", "copy");
    expect(again).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.recordedAt).toBe("2026-01-01T00:00:00.000Z");
    g.addEdge("a", "b", "other");
    expect(g.all()).toHaveLength(2);
  });

  it("dedupes duplicates in the initial edge list", () => {
    const e = { from: "a", to: "b", transformation: "t", recordedAt: "x" };
    expect(new LineageGraph(fixed, [e, { ...e }]).all()).toHaveLength(1);
  });

  it("reports impact and provenance nearest first with depth and via", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("source:s", "Memory.content", "ingest");
    g.addEdge("Memory.content", "metric:m", "count");
    g.addEdge("metric:m", "agent:a", "read");
    expect(g.impact("source:s")).toEqual([
      { node: "Memory.content", depth: 1, via: "ingest" },
      { node: "metric:m", depth: 2, via: "count" },
      { node: "agent:a", depth: 3, via: "read" },
    ]);
    expect(g.provenance("agent:a").map((i) => i.node)).toEqual(["metric:m", "Memory.content", "source:s"]);
    expect(g.impact("unknown")).toEqual([]);
  });

  it("honours maxDepth and terminates on cycles without revisiting the start", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("a", "b", "t");
    g.addEdge("b", "c", "t");
    g.addEdge("c", "a", "t");
    expect(g.impact("a").map((i) => i.node)).toEqual(["b", "c"]);
    expect(g.impact("a", 1).map((i) => i.node)).toEqual(["b"]);
    expect(g.impact("a", 0)).toEqual([]);
  });

  it("lists a diamond's shared node once, at its shortest depth", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("a", "b", "t");
    g.addEdge("a", "c", "t");
    g.addEdge("b", "d", "t");
    g.addEdge("c", "d", "t");
    const d = g.impact("a").filter((i) => i.node === "d");
    expect(d).toEqual([{ node: "d", depth: 2, via: "t" }]);
  });

  it("terminates on cycles and never lists the start node", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("a", "b", "t");
    g.addEdge("b", "c", "t");
    g.addEdge("c", "a", "t");
    const nodes = g.impact("a").map((i) => i.node);
    expect(nodes.sort()).toEqual(["b", "c"]);
  });

  it("returns nothing for unknown nodes or maxDepth 0", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("a", "b", "t");
    expect(g.impact("zzz")).toEqual([]);
    expect(g.provenance("zzz")).toEqual([]);
    expect(g.impact("a", 0)).toEqual([]);
  });

  it("replaceAll swaps the edge set and resets dedupe keys", () => {
    const g = new LineageGraph(fixed);
    g.addEdge("a", "b", "t");
    g.replaceAll([{ from: "x", to: "y", transformation: "t", recordedAt: "2026-01-01T00:00:00.000Z" }]);
    expect(g.all().map((e) => e.from)).toEqual(["x"]);
    expect(g.impact("a")).toEqual([]);
    g.addEdge("a", "b", "t");
    expect(g.all()).toHaveLength(2);
  });
});
