// © Infinitum Corporation®. All rights reserved.
import { mkdtempSync, readdirSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptySnapshot, JsonFileOntologyStore, MemoryOntologyStore } from "./index.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "onto-store-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("MemoryOntologyStore", () => {
  it("starts empty and isolates saved snapshots from later mutation", () => {
    const s = new MemoryOntologyStore();
    expect(s.load()).toEqual(emptySnapshot());
    const snap = emptySnapshot();
    s.save(snap);
    snap.links.push({ id: "x", linkType: "t", source: "A:1", target: "B:1", createdAt: "" });
    expect(s.load().links).toEqual([]);
  });
});

describe("JsonFileOntologyStore", () => {
  it("returns an empty snapshot when the file does not exist", () => {
    expect(new JsonFileOntologyStore(join(tmp(), "none.json")).load()).toEqual(emptySnapshot());
  });

  it("creates parent directories, round-trips and leaves no temp files", () => {
    const dir = tmp();
    const path = join(dir, "a", "b", "o.json");
    const store = new JsonFileOntologyStore(path);
    store.save(emptySnapshot());
    expect(store.load()).toEqual(emptySnapshot());
    expect(readdirSync(join(dir, "a", "b"))).toEqual(["o.json"]);
  });

  it("rejects invalid JSON, non-objects, wrong format and missing arrays", () => {
    const dir = tmp();
    const path = join(dir, "o.json");
    const store = new JsonFileOntologyStore(path);
    writeFileSync(path, "{nope");
    expect(() => store.load()).toThrow(/not valid JSON/);
    writeFileSync(path, "[]");
    expect(() => store.load()).toThrow(/not a JSON object/);
    writeFileSync(path, JSON.stringify({ format: "other" }));
    expect(() => store.load()).toThrow(/unsupported ontology snapshot format 'other'/);
    writeFileSync(path, JSON.stringify({ format: "eidetic.ontology/v1", objects: [], links: [], lineage: [] }));
    expect(() => store.load()).toThrow(/missing 'audit'/);
  });

  it("cleans up the temp file when the rename fails", () => {
    const dir = tmp();
    const path = join(dir, "target");
    mkdirSync(path); // renaming a file over a directory fails
    expect(() => new JsonFileOntologyStore(path).save(emptySnapshot())).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});
