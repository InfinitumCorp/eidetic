// © Infinitum Corporation®. All rights reserved.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptySnapshot, JsonFileOntologyStore, MemoryOntologyStore } from "./index.js";

describe("ontology stores", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "ontology-store-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("returns an empty snapshot when the file does not exist", () => {
    expect(new JsonFileOntologyStore(join(tmp(), "none.json")).load()).toEqual(emptySnapshot());
  });

  it.each([
    ["invalid JSON", "{not json", /not valid JSON/],
    ["a JSON array", "[]", /not a JSON object/],
    ["JSON null", "null", /not a JSON object/],
    ["a missing format", "{}", /unsupported ontology snapshot format 'undefined'/],
  ])("rejects %s", (_name, content, message) => {
    const path = join(tmp(), "o.json");
    writeFileSync(path, content);
    expect(() => new JsonFileOntologyStore(path).load()).toThrow(message);
  });

  it.each(["objects", "links", "lineage", "audit"] as const)("rejects a snapshot missing '%s'", (key) => {
    const path = join(tmp(), "o.json");
    const snap: Record<string, unknown> = { ...emptySnapshot() };
    delete snap[key];
    writeFileSync(path, JSON.stringify(snap));
    expect(() => new JsonFileOntologyStore(path).load()).toThrow(`missing '${key}'`);
  });

  it("saves atomically, leaving no temp files and overwriting the previous snapshot", () => {
    const dir = tmp();
    const store = new JsonFileOntologyStore(join(dir, "sub", "o.json"));
    const snap = emptySnapshot();
    store.save(snap);
    snap.lineage.push({ from: "a", to: "b", transformation: "t", recordedAt: "2026-01-01T00:00:00.000Z" });
    store.save(snap);
    expect(store.load().lineage).toHaveLength(1);
    expect(readdirSync(join(dir, "sub"))).toEqual(["o.json"]);
  });

  it("removes its temp file and keeps the target intact when the rename fails", () => {
    const dir = tmp();
    // A directory at the target path makes renameSync fail after the temp file was written.
    const target = join(dir, "o.json");
    mkdirSync(target);
    expect(() => new JsonFileOntologyStore(target).save(emptySnapshot())).toThrow();
    expect(readdirSync(dir)).toEqual(["o.json"]);
  });

  it("MemoryOntologyStore isolates saved state from later mutation", () => {
    const store = new MemoryOntologyStore();
    const snap = emptySnapshot();
    store.save(snap);
    snap.lineage.push({ from: "a", to: "b", transformation: "t", recordedAt: "x" });
    expect(store.load().lineage).toHaveLength(0);
    store.load().lineage.push({ from: "a", to: "b", transformation: "t", recordedAt: "x" });
    expect(store.load().lineage).toHaveLength(0);
  });
});
