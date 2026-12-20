// © Infinitum Corporation®. All rights reserved.
//
// Persistence for ontology instances. The engine keeps an in-memory index and writes the whole
// snapshot through a store after every committed change. JsonFileOntologyStore writes atomically
// (temp file + rename) so a crash mid-write leaves the previous snapshot intact.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

export interface ObjectInstance {
  type: string;
  id: string;
  properties: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** Bumped on each write; lets callers detect lost updates. */
  revision: number;
}

export interface LinkInstance {
  id: string;
  linkType: string;
  source: string; // "Type:id"
  target: string; // "Type:id"
  createdAt: string;
}

export interface LineageEdge {
  from: string;
  to: string;
  transformation: string;
  recordedAt: string;
}

export interface OntologyAuditEntry {
  seq: number;
  recordedAt: string;
  actorId: string;
  action: string;
  outcome: "committed" | "denied";
  target: string | null;
  payloadHash: string;
  changes: unknown[];
  reason?: string;
  prevHash: string;
  hash: string;
}

export interface OntologySnapshot {
  format: "eidetic.ontology/v1";
  objects: ObjectInstance[];
  links: LinkInstance[];
  lineage: LineageEdge[];
  audit: OntologyAuditEntry[];
}

export function emptySnapshot(): OntologySnapshot {
  return { format: "eidetic.ontology/v1", objects: [], links: [], lineage: [], audit: [] };
}

export interface OntologyStore {
  load(): OntologySnapshot;
  save(snapshot: OntologySnapshot): void;
}

export class MemoryOntologyStore implements OntologyStore {
  private snapshot: string = JSON.stringify(emptySnapshot());
  load(): OntologySnapshot {
    return JSON.parse(this.snapshot) as OntologySnapshot;
  }
  save(snapshot: OntologySnapshot): void {
    this.snapshot = JSON.stringify(snapshot);
  }
}

export class JsonFileOntologyStore implements OntologyStore {
  constructor(private readonly path: string) {}

  load(): OntologySnapshot {
    if (!existsSync(this.path)) return emptySnapshot();
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (err) {
      throw new Error(`ontology snapshot ${this.path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`ontology snapshot ${this.path} is not a JSON object`);
    const parsed = raw as Partial<OntologySnapshot>;
    if (parsed.format !== "eidetic.ontology/v1") throw new Error(`unsupported ontology snapshot format '${String(parsed.format)}' in ${this.path}`);
    for (const key of ["objects", "links", "lineage", "audit"] as const) {
      if (!Array.isArray(parsed[key])) throw new Error(`ontology snapshot ${this.path} is missing '${key}'`);
    }
    return parsed as OntologySnapshot;
  }

  save(snapshot: OntologySnapshot): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (err) {
      // Don't leave an orphaned temp file behind when the write or the rename fails.
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}
