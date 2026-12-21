// © Infinitum Corporation®. All rights reserved.
//
// Lineage graph: object- and field-level edges from upstream sources through transformations to
// ontology objects and on to downstream consumers (metrics, agents). Node ids are free-form but
// follow a convention: "source:<name>", "Memory:<id>", "Memory.content" (field), "metric:<name>",
// "agent:<name>".

import type { LineageEdge } from "./store.js";

export interface ImpactEntry {
  node: string;
  depth: number;
  via: string;
}

export class LineageGraph {
  private readonly edges: LineageEdge[] = [];
  private readonly keys = new Set<string>();

  constructor(private readonly clock: () => Date = () => new Date(), initial: LineageEdge[] = []) {
    for (const e of initial) this.insert(e);
  }

  private insert(e: LineageEdge): LineageEdge {
    const key = `${e.from}\u0000${e.to}\u0000${e.transformation}`;
    if (this.keys.has(key)) return this.edges.find((x) => x.from === e.from && x.to === e.to && x.transformation === e.transformation)!;
    this.keys.add(key);
    const frozen = Object.freeze({ ...e });
    this.edges.push(frozen);
    return frozen;
  }

  /** Replaces every edge (used when restoring a verified snapshot). */
  replaceAll(edges: LineageEdge[]): void {
    this.edges.length = 0;
    this.keys.clear();
    for (const e of edges) this.insert(e);
  }

  addEdge(from: string, to: string, transformation: string): LineageEdge {
    if (!from || !to || !transformation) throw new Error("lineage edge needs from, to and transformation");
    if (from === to) throw new Error(`lineage edge cannot point '${from}' at itself`);
    return this.insert({ from, to, transformation, recordedAt: this.clock().toISOString() });
  }

  upstream(node: string): LineageEdge[] {
    return this.edges.filter((e) => e.to === node);
  }

  downstream(node: string): LineageEdge[] {
    return this.edges.filter((e) => e.from === node);
  }

  /** Every node that depends, directly or transitively, on `node`, nearest first. */
  impact(node: string, maxDepth = 32): ImpactEntry[] {
    return this.walk(node, maxDepth, (n) => this.downstream(n).map((e) => [e.to, e.transformation] as const));
  }

  /** Every node `node` is derived from, nearest first. */
  provenance(node: string, maxDepth = 32): ImpactEntry[] {
    return this.walk(node, maxDepth, (n) => this.upstream(n).map((e) => [e.from, e.transformation] as const));
  }

  private walk(start: string, maxDepth: number, next: (n: string) => (readonly [string, string])[]): ImpactEntry[] {
    const seen = new Set([start]);
    const out: ImpactEntry[] = [];
    let frontier = [start];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const following: string[] = [];
      for (const n of frontier) {
        for (const [m, via] of next(n)) {
          if (seen.has(m)) continue;
          seen.add(m);
          out.push({ node: m, depth, via });
          following.push(m);
        }
      }
      frontier = following;
    }
    return out;
  }

  /** Removes every edge whose "from -> to" subject is listed; returns the removed edges. */
  removeBySubject(subjects: ReadonlySet<string>): LineageEdge[] {
    const removed = this.edges.filter((e) => subjects.has(`${e.from} -> ${e.to}`));
    if (removed.length) this.replaceAll(this.edges.filter((e) => !subjects.has(`${e.from} -> ${e.to}`)));
    return removed;
  }

  all(): LineageEdge[] {
    return [...this.edges];
  }
}
