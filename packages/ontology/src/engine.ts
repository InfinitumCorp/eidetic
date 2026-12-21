// © Infinitum Corporation®. All rights reserved.
//
// Ontology engine: validated object and link writes, filtered search, link traversal, governed
// metric aggregation and the hash-chained audit trail. Every write goes through applyChanges(),
// which validates the whole batch on a working copy first and commits all-or-nothing, so a dry
// run and a real run take exactly the same path.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import { LineageGraph } from "./lineage.js";
import { OntologyRegistry, OntologyValidationError, type Condition, type MetricDefinition, type Scalar } from "./registry.js";
import {
  emptySnapshot,
  MemoryOntologyStore,
  type LineageEdge,
  type LinkInstance,
  type ObjectInstance,
  type OntologyAuditEntry,
  type OntologySnapshot,
  type OntologyStore,
} from "./store.js";

export const AUDIT_GENESIS = "0".repeat(64);

export type Change =
  | { op: "create"; type: string; properties: Record<string, unknown> }
  | { op: "update"; ref: string; set: Record<string, unknown> }
  | { op: "link"; linkType: string; source: string; target: string }
  | { op: "unlink"; linkType: string; source: string; target: string };


export interface SearchQuery {
  type: string;
  where?: Record<string, Condition>;
  orderBy?: { property: string; direction?: "asc" | "desc" };
  limit?: number;
  offset?: number;
}

export type Direction = "out" | "in" | "both";

export interface Neighbour {
  link: LinkInstance;
  direction: "out" | "in";
  object: ObjectInstance;
}

export interface TraversalHit {
  object: ObjectInstance;
  depth: number;
  path: string[];
}

export interface AggregateOptions {
  where?: Record<string, Condition>;
  /** Group by a property value, or by the object reached over a link type. */
  groupBy?: { property: string } | { linkType: string; direction?: "out" | "in" };
}

export interface AggregateRow {
  group: string | null;
  value: number | null;
  count: number;
}

export const MAX_TRAVERSAL_DEPTH = 8;
const MAX_PATHS = 100;
const DAY_MS = 86_400_000;

export function ref(type: string, id: string | number): string {
  return `${type}:${id}`;
}

export function parseRef(r: string): { type: string; id: string } {
  const i = r.indexOf(":");
  if (i <= 0 || i === r.length - 1) throw new OntologyValidationError([`'${r}' is not an object reference (Type:id)`]);
  return { type: r.slice(0, i), id: r.slice(i + 1) };
}

function linkId(linkType: string, source: string, target: string): string {
  return `${linkType}|${source}|${target}`;
}

interface State {
  objects: Map<string, ObjectInstance>;
  links: Map<string, LinkInstance>;
}

function cloneState(s: State): State {
  return {
    objects: new Map([...s.objects].map(([k, v]) => [k, structuredClone(v)])),
    links: new Map(s.links),
  };
}

const CONDITION_OPERATORS = new Set(["eq", "ne", "gt", "gte", "lt", "lte", "in", "contains"]);

/** Rejects malformed conditions (arrays, unknown operators) that would otherwise silently match every row. */
function assertCondition(property: string, cond: unknown): void {
  if (typeof cond !== "object" || cond === null) return;
  const errors: string[] = [];
  if (Array.isArray(cond)) errors.push(`condition on '${property}' must be a scalar or an operator object`);
  else {
    const keys = Object.keys(cond);
    if (!keys.length) errors.push(`condition on '${property}' has no operators`);
    for (const k of keys) if (!CONDITION_OPERATORS.has(k)) errors.push(`unknown operator '${k}' in condition on '${property}'`);
    const inList = (cond as { in?: unknown }).in;
    if (inList !== undefined && !Array.isArray(inList)) errors.push(`'in' operator on '${property}' requires an array`);
    const c = cond as Record<string, unknown>;
    for (const op of ["gt", "gte", "lt", "lte"]) {
      if (c[op] !== undefined && typeof c[op] !== "number" && typeof c[op] !== "string") errors.push(`'${op}' operator on '${property}' requires a number or string`);
    }
    if (c.contains !== undefined && !["string", "number", "boolean"].includes(typeof c.contains)) errors.push(`'contains' operator on '${property}' requires a scalar`);
  }
  if (errors.length) throw new OntologyValidationError(errors);
}

function matches(value: unknown, cond: Condition): boolean {
  if (typeof cond !== "object" || cond === null) return value === cond;
  const cmp = (a: unknown, b: number | string): number => {
    if (typeof a === "number" && typeof b === "number") return a - b;
    if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
    return NaN;
  };
  if (cond.eq !== undefined && value !== cond.eq) return false;
  if (cond.ne !== undefined && value === cond.ne) return false;
  if (cond.in !== undefined && !cond.in.includes(value as Scalar)) return false;
  if (cond.contains !== undefined) {
    if (typeof value === "string") {
      if (!value.toLowerCase().includes(String(cond.contains).toLowerCase())) return false;
    } else if (Array.isArray(value)) {
      if (!value.includes(cond.contains)) return false;
    } else return false;
  }
  for (const [key, test] of [["gt", (c: number) => c > 0], ["gte", (c: number) => c >= 0], ["lt", (c: number) => c < 0], ["lte", (c: number) => c <= 0]] as const) {
    const bound = cond[key];
    if (bound === undefined) continue;
    if (value === undefined || value === null) return false;
    const c = cmp(value, bound);
    if (Number.isNaN(c) || !test(c)) return false;
  }
  return true;
}

export interface EngineOptions {
  store?: OntologyStore;
  clock?: () => Date;
}

export class OntologyEngine {
  readonly store: OntologyStore;
  readonly lineage: LineageGraph;
  private readonly clock: () => Date;
  private state: State;
  private audit: OntologyAuditEntry[];

  constructor(readonly registry: OntologyRegistry, options: EngineOptions = {}) {
    this.store = options.store ?? new MemoryOntologyStore();
    this.clock = options.clock ?? (() => new Date());
    const snap = this.store.load();
    this.state = {
      objects: new Map(snap.objects.map((o) => [ref(o.type, o.id), o])),
      links: new Map(snap.links.map((l) => [l.id, l])),
    };
    this.audit = snap.audit.map((e) => Object.freeze({ ...e }));
    this.lineage = new LineageGraph(this.clock, snap.lineage);
    const check = this.verifyAudit();
    if (!check.ok) throw new Error(`ontology audit chain is broken at seq ${check.brokenAt}: ${check.reason}`);
  }

  now(): Date {
    return this.clock();
  }

  // ---------- writes ----------

  /** Validates `changes` as one batch without committing. Returns the errors (empty = would succeed). */
  planChanges(changes: Change[]): string[] {
    try {
      this.applyTo(cloneState(this.state), changes);
      return [];
    } catch (err) {
      return err instanceof OntologyValidationError ? err.errors : [err instanceof Error ? err.message : String(err)];
    }
  }

  /** Validates and commits `changes` all-or-nothing, then persists the snapshot. */
  applyChanges(changes: Change[]): ObjectInstance[] {
    const working = cloneState(this.state);
    const touched = this.applyTo(working, changes);
    const previous = this.state;
    this.state = working;
    try {
      this.persist();
    } catch (err) {
      this.state = previous;
      throw err;
    }
    return touched.map((r) => structuredClone(this.state.objects.get(r)!));
  }

  createObject(type: string, properties: Record<string, unknown>): ObjectInstance {
    return this.applyChanges([{ op: "create", type, properties }])[0]!;
  }

  updateObject(objectRef: string, set: Record<string, unknown>): ObjectInstance {
    return this.applyChanges([{ op: "update", ref: objectRef, set }])[0]!;
  }

  link(linkType: string, source: string, target: string): LinkInstance {
    this.applyChanges([{ op: "link", linkType, source, target }]);
    return this.state.links.get(linkId(linkType, source, target))!;
  }

  unlink(linkType: string, source: string, target: string): void {
    this.applyChanges([{ op: "unlink", linkType, source, target }]);
  }

  /**
   * Removes stored links by id without schema validation and persists. Only for integrity repair
   * (a dangling link or one with an unregistered type cannot pass applyChanges). Unknown ids are skipped.
   */
  pruneLinks(ids: string[]): LinkInstance[] {
    const removed: LinkInstance[] = [];
    for (const id of ids) {
      const l = this.state.links.get(id);
      if (!l) continue;
      this.state.links.delete(id);
      removed.push(l);
    }
    if (removed.length) this.persist();
    return removed;
  }

  /** Removes lineage edges by "from -> to" subject (used by repair for edges to missing objects) and persists. */
  pruneLineage(subjects: string[]): LineageEdge[] {
    const removed = this.lineage.removeBySubject(new Set(subjects));
    if (removed.length) this.persist();
    return removed;
  }

  private applyTo(s: State, changes: Change[]): string[] {
    const at = this.clock().toISOString();
    const touched: string[] = [];
    changes.forEach((c, i) => {
      const fail = (msg: string): never => {
        throw new OntologyValidationError([`change ${i} (${c.op}): ${msg}`]);
      };
      switch (c.op) {
        case "create": {
          const t = this.registry.getObjectType(c.type) ?? fail(`object type '${c.type}' is not registered`);
          if (t.deprecated) fail(`object type '${c.type}' is deprecated: ${t.deprecated.reason}`);
          const errs = this.registry.validateObject(c.type, c.properties);
          if (errs.length) fail(errs.join("; "));
          const r = ref(c.type, String(c.properties[t.primaryKey]));
          if (s.objects.has(r)) fail(`'${r}' already exists`);
          s.objects.set(r, { type: c.type, id: String(c.properties[t.primaryKey]), properties: structuredClone(c.properties), createdAt: at, updatedAt: at, revision: 1 });
          touched.push(r);
          break;
        }
        case "update": {
          const obj = s.objects.get(c.ref) ?? fail(`'${c.ref}' does not exist`);
          const t = this.registry.requireObjectType(obj.type);
          if (t.primaryKey in c.set && c.set[t.primaryKey] !== obj.properties[t.primaryKey]) fail(`primary key '${t.primaryKey}' cannot change`);
          const errs = this.registry.validateObject(obj.type, c.set, { partial: true });
          if (errs.length) fail(errs.join("; "));
          const next = { ...obj.properties };
          for (const [k, v] of Object.entries(c.set)) {
            if (v === null || v === undefined) {
              if (Object.hasOwn(t.properties, k) && t.properties[k]?.required) fail(`required property '${k}' cannot be cleared`);
              delete next[k];
            } else next[k] = structuredClone(v);
          }
          s.objects.set(c.ref, { ...obj, properties: next, updatedAt: at, revision: obj.revision + 1 });
          touched.push(c.ref);
          break;
        }
        case "link": {
          const lt = this.registry.getLinkType(c.linkType) ?? fail(`link type '${c.linkType}' is not registered`);
          const src = s.objects.get(c.source) ?? fail(`source '${c.source}' does not exist`);
          const tgt = s.objects.get(c.target) ?? fail(`target '${c.target}' does not exist`);
          if (src.type !== lt.sourceType) fail(`'${c.linkType}' needs a ${lt.sourceType} source, got ${src.type}`);
          if (tgt.type !== lt.targetType) fail(`'${c.linkType}' needs a ${lt.targetType} target, got ${tgt.type}`);
          const id = linkId(c.linkType, c.source, c.target);
          if (s.links.has(id)) break; // idempotent
          const sameType = [...s.links.values()].filter((l) => l.linkType === c.linkType);
          const sourceSingle = lt.cardinality === "one-to-one" || lt.cardinality === "many-to-one";
          const targetSingle = lt.cardinality === "one-to-one" || lt.cardinality === "one-to-many";
          if (sourceSingle && sameType.some((l) => l.source === c.source)) fail(`'${c.source}' already has a '${c.linkType}' link (${lt.cardinality})`);
          if (targetSingle && sameType.some((l) => l.target === c.target)) fail(`'${c.target}' is already the target of a '${c.linkType}' link (${lt.cardinality})`);
          s.links.set(id, { id, linkType: c.linkType, source: c.source, target: c.target, createdAt: at });
          break;
        }
        case "unlink": {
          const id = linkId(c.linkType, c.source, c.target);
          if (!s.links.delete(id)) fail(`no '${c.linkType}' link from '${c.source}' to '${c.target}'`);
          break;
        }
        default:
          fail(`unknown change op`);
      }
    });
    return touched;
  }

  // ---------- reads ----------

  getObject(objectRef: string): ObjectInstance | undefined {
    const o = this.state.objects.get(objectRef);
    return o ? structuredClone(o) : undefined;
  }

  search(q: SearchQuery): { total: number; items: ObjectInstance[] } {
    const t = this.registry.requireObjectType(q.type);
    for (const k of Object.keys(q.where ?? {})) if (!Object.hasOwn(t.properties, k)) throw new OntologyValidationError([`'${k}' is not a property of '${q.type}'`]);
    if (q.orderBy && !Object.hasOwn(t.properties, q.orderBy.property)) throw new OntologyValidationError([`'${q.orderBy.property}' is not a property of '${q.type}'`]);
    if (q.orderBy?.direction !== undefined && q.orderBy.direction !== "asc" && q.orderBy.direction !== "desc") throw new OntologyValidationError([`orderBy direction must be 'asc' or 'desc'`]);
    let rows = this.filterObjects(q.type, q.where);
    if (q.orderBy) {
      const { property, direction = "asc" } = q.orderBy;
      const sign = direction === "desc" ? -1 : 1;
      rows.sort((a, b) => {
        const x = a.properties[property];
        const y = b.properties[property];
        if (x === y) return a.id.localeCompare(b.id);
        const xMissing = x === undefined || x === null;
        const yMissing = y === undefined || y === null;
        if (xMissing && yMissing) return a.id.localeCompare(b.id);
        if (xMissing) return 1;
        if (yMissing) return -1;
        const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
        return cmp === 0 ? a.id.localeCompare(b.id) : cmp * sign;
      });
    } else rows.sort((a, b) => a.id.localeCompare(b.id));
    const total = rows.length;
    for (const [name, v] of [["offset", q.offset], ["limit", q.limit]] as const) {
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))) throw new OntologyValidationError([`'${name}' must be a finite number`]);
    }
    const offset = Math.floor(Math.max(0, q.offset ?? 0));
    const limit = Math.floor(Math.min(Math.max(1, q.limit ?? 100), 1000));
    rows = rows.slice(offset, offset + limit);
    return { total, items: rows.map((o) => structuredClone(o)) };
  }

  private filterObjects(type: string, where?: Record<string, Condition>): ObjectInstance[] {
    const out: ObjectInstance[] = [];
    if (where) for (const [k, c] of Object.entries(where)) assertCondition(k, c);
    for (const o of this.state.objects.values()) {
      if (o.type !== type) continue;
      if (where && !Object.entries(where).every(([k, c]) => matches(o.properties[k], c))) continue;
      out.push(o);
    }
    return out;
  }

  neighbours(objectRef: string, opts: { linkType?: string; direction?: Direction } = {}): Neighbour[] {
    if (!this.state.objects.has(objectRef)) throw new OntologyValidationError([`'${objectRef}' does not exist`]);
    if (opts.linkType !== undefined) this.registry.requireLinkType(opts.linkType);
    const dir = opts.direction ?? "both";
    if (dir !== "out" && dir !== "in" && dir !== "both") throw new OntologyValidationError([`direction must be 'out', 'in' or 'both'`]);
    const out: Neighbour[] = [];
    for (const l of this.state.links.values()) {
      if (opts.linkType !== undefined && l.linkType !== opts.linkType) continue;
      if ((dir === "out" || dir === "both") && l.source === objectRef) out.push({ link: l, direction: "out", object: structuredClone(this.state.objects.get(l.target)!) });
      if ((dir === "in" || dir === "both") && l.target === objectRef) out.push({ link: l, direction: "in", object: structuredClone(this.state.objects.get(l.source)!) });
    }
    return out.sort((a, b) => a.link.id.localeCompare(b.link.id));
  }

  /** Breadth-first walk from `start`; each object is reported once at its shortest depth. */
  traverse(start: string, opts: { linkTypes?: string[]; direction?: Direction; maxDepth?: number } = {}): TraversalHit[] {
    if (!this.state.objects.has(start)) throw new OntologyValidationError([`'${start}' does not exist`]);
    if (opts.direction !== undefined && opts.direction !== "out" && opts.direction !== "in" && opts.direction !== "both") throw new OntologyValidationError([`direction must be 'out', 'in' or 'both'`]);
    for (const lt of opts.linkTypes ?? []) this.registry.requireLinkType(lt);
    if (opts.maxDepth !== undefined && (typeof opts.maxDepth !== "number" || !Number.isFinite(opts.maxDepth))) throw new OntologyValidationError([`'maxDepth' must be a finite number`]);
    const maxDepth = Math.min(opts.maxDepth ?? 2, MAX_TRAVERSAL_DEPTH);
    const seen = new Set([start]);
    const out: TraversalHit[] = [];
    let frontier: { r: string; path: string[] }[] = [{ r: start, path: [start] }];
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next: typeof frontier = [];
      for (const f of frontier) {
        for (const n of this.neighbours(f.r, { direction: opts.direction })) {
          if (opts.linkTypes && !opts.linkTypes.includes(n.link.linkType)) continue;
          const r = ref(n.object.type, n.object.id);
          if (seen.has(r)) continue;
          seen.add(r);
          const path = [...f.path, r];
          out.push({ object: n.object, depth, path });
          next.push({ r, path });
        }
      }
      frontier = next;
    }
    return out;
  }

  /** All simple paths from `from` to `to` of at most `maxDepth` hops, shortest first. */
  paths(from: string, to: string, opts: { linkTypes?: string[]; maxDepth?: number } = {}): string[][] {
    for (const r of [from, to]) if (!this.state.objects.has(r)) throw new OntologyValidationError([`'${r}' does not exist`]);
    if (opts.maxDepth !== undefined && (typeof opts.maxDepth !== "number" || !Number.isFinite(opts.maxDepth))) throw new OntologyValidationError([`'maxDepth' must be a finite number`]);
    for (const lt of opts.linkTypes ?? []) this.registry.requireLinkType(lt);
    const maxDepth = Math.floor(Math.min(opts.maxDepth ?? 4, MAX_TRAVERSAL_DEPTH));
    const found: string[][] = [];
    // Iterative deepening: collect paths of exactly `limit` hops per pass so the MAX_PATHS cap
    // always keeps the shortest paths rather than whichever the depth-first walk meets first.
    let limit = 1;
    const dfs = (cur: string, path: string[]) => {
      if (found.length >= MAX_PATHS) return;
      if (cur === to && path.length > 1) {
        if (path.length - 1 === limit) found.push(path);
        return;
      }
      if (path.length - 1 >= limit) return;
      for (const n of this.neighbours(cur)) {
        if (opts.linkTypes && !opts.linkTypes.includes(n.link.linkType)) continue;
        const r = ref(n.object.type, n.object.id);
        if (path.includes(r)) continue;
        dfs(r, [...path, r]);
      }
    };
    for (; limit <= maxDepth && found.length < MAX_PATHS; limit++) dfs(from, [from]);
    return found.sort((a, b) => a.length - b.length || a.join().localeCompare(b.join()));
  }

  // ---------- metrics ----------

  aggregate(metricName: string, opts: AggregateOptions = {}): AggregateRow[] {
    const m = this.registry.getMetric(metricName) ?? (() => { throw new OntologyValidationError([`metric '${metricName}' is not registered`]); })();
    const t = this.registry.requireObjectType(m.objectType);
    for (const k of Object.keys(opts.where ?? {})) if (!Object.hasOwn(t.properties, k)) throw new OntologyValidationError([`'${k}' is not a property of '${t.name}'`]);
    const base = { ...(m.filter ?? {}), ...(opts.where ?? {}) } as Record<string, Condition>;
    const rows = this.filterObjects(m.objectType, base);
    const groups = new Map<string | null, ObjectInstance[]>();
    const add = (g: string | null, o: ObjectInstance) => {
      const list = groups.get(g) ?? [];
      list.push(o);
      groups.set(g, list);
    };
    const gb = opts.groupBy;
    if (gb !== undefined && (gb === null || typeof gb !== "object" || !("property" in gb || "linkType" in gb))) throw new OntologyValidationError([`groupBy must specify a 'property' or a 'linkType'`]);
    if (gb && "property" in gb) {
      if (!Object.hasOwn(t.properties, gb.property)) throw new OntologyValidationError([`'${gb.property}' is not a property of '${t.name}'`]);
      for (const o of rows) {
        const v = o.properties[gb.property];
        add(v === undefined || v === null ? null : String(v), o);
      }
    } else if (gb && "linkType" in gb) {
      const lt = this.registry.requireLinkType(gb.linkType);
      const dir = gb.direction ?? (lt.sourceType === t.name ? "out" : "in");
      for (const o of rows) {
        const ns = this.neighbours(ref(o.type, o.id), { linkType: gb.linkType, direction: dir });
        if (!ns.length) add(null, o);
        for (const n of ns) add(ref(n.object.type, n.object.id), o);
      }
    } else {
      groups.set(null, rows);
    }
    const now = this.clock().getTime();
    return [...groups.entries()]
      .map(([group, objs]) => ({ group, count: objs.length, value: this.compute(m, objs, now) }))
      .sort((a, b) => (a.group ?? "￿").localeCompare(b.group ?? "￿"));
  }

  /** Single value of a metric over all matching objects. */
  metricValue(metricName: string, where?: Record<string, Condition>): number | null {
    return this.aggregate(metricName, { where })[0]?.value ?? null;
  }

  private compute(m: MetricDefinition, objs: ObjectInstance[], now: number): number | null {
    const num = (o: ObjectInstance, p: string): number | undefined => {
      const v = o.properties[p];
      if (m.transform === "age_days" && p === m.property) {
        if (typeof v !== "string") return undefined;
        // An unparseable date is no value at all; a NaN would poison every sum, average, min and max.
        const days = (now - Date.parse(v)) / DAY_MS;
        return Number.isFinite(days) ? days : undefined;
      }
      return typeof v === "number" && Number.isFinite(v) ? v : undefined;
    };
    switch (m.aggregation) {
      case "count":
        return objs.length;
      case "ratio": {
        let n = 0;
        let d = 0;
        for (const o of objs) {
          n += num(o, m.numerator!) ?? 0;
          d += num(o, m.denominator!) ?? 0;
        }
        return d === 0 ? null : n / d;
      }
      default: {
        const vals = objs.map((o) => num(o, m.property!)).filter((v): v is number => v !== undefined);
        if (!vals.length) return m.aggregation === "sum" ? 0 : null;
        if (m.aggregation === "sum") return vals.reduce((a, b) => a + b, 0);
        if (m.aggregation === "avg") return vals.reduce((a, b) => a + b, 0) / vals.length;
        if (m.aggregation === "min") return vals.reduce((a, b) => (b < a ? b : a));
        return vals.reduce((a, b) => (b > a ? b : a));
      }
    }
  }

  // ---------- audit ----------

  appendAudit(core: Omit<OntologyAuditEntry, "seq" | "recordedAt" | "prevHash" | "hash">): OntologyAuditEntry {
    const prevHash = this.audit.at(-1)?.hash ?? AUDIT_GENESIS;
    const body = { ...core, seq: this.audit.length + 1, recordedAt: this.clock().toISOString() };
    const entry = Object.freeze({ ...body, prevHash, hash: auditHash(prevHash, body) }) as OntologyAuditEntry;
    this.audit.push(entry);
    try {
      this.persist();
    } catch (err) {
      this.audit.pop();
      throw err;
    }
    return entry;
  }

  auditLog(): OntologyAuditEntry[] {
    return [...this.audit];
  }

  verifyAudit(entries: OntologyAuditEntry[] = this.audit): { ok: true } | { ok: false; brokenAt: number; reason: string } {
    let prev = AUDIT_GENESIS;
    for (let i = 0; i < entries.length; i++) {
      const { prevHash, hash, ...body } = entries[i]!;
      if (body.seq !== i + 1) return { ok: false, brokenAt: i + 1, reason: "sequence gap" };
      if (prevHash !== prev) return { ok: false, brokenAt: body.seq, reason: "prevHash does not match previous entry" };
      if (auditHash(prevHash, body) !== hash) return { ok: false, brokenAt: body.seq, reason: "entry hash does not match its content" };
      prev = hash;
    }
    return { ok: true };
  }

  // ---------- persistence ----------

  snapshot(): OntologySnapshot {
    return {
      ...emptySnapshot(),
      objects: [...this.state.objects.values()],
      links: [...this.state.links.values()],
      lineage: this.lineage.all(),
      audit: [...this.audit],
    };
  }

  /**
   * Replaces objects, links, lineage and audit with a snapshot, then persists. The audit chain of the
   * snapshot must verify. If persisting fails the previous state is put back.
   */
  replaceSnapshot(snap: OntologySnapshot): void {
    const check = this.verifyAudit(snap.audit);
    if (!check.ok) throw new Error(`snapshot audit chain is broken at seq ${check.brokenAt}: ${check.reason}`);
    const prev = { state: this.state, audit: this.audit, lineage: this.lineage.all() };
    this.state = {
      objects: new Map(snap.objects.map((o) => [ref(o.type, o.id), structuredClone(o)])),
      links: new Map(snap.links.map((l) => [l.id, structuredClone(l)])),
    };
    this.audit = snap.audit.map((e) => Object.freeze({ ...e }));
    this.lineage.replaceAll(snap.lineage);
    try {
      this.persist();
    } catch (err) {
      this.state = prev.state;
      this.audit = prev.audit;
      this.lineage.replaceAll(prev.lineage);
      throw err;
    }
  }

  /** Writes the current state through the store (lineage edges added directly are saved here too). */
  persist(): void {
    this.store.save(this.snapshot());
  }
}

export function auditHash(prevHash: string, body: Omit<OntologyAuditEntry, "prevHash" | "hash">): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(body)}`);
}
