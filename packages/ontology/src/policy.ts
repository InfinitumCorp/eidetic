// © Infinitum Corporation®. All rights reserved.
//
// Read-side governance: column-level masking for people and agents. A property declared with
// `readRoles` is removed from every object an actor without one of those roles receives (search,
// get, neighbours, traversal), and that actor may not filter, sort or group on it either, since a
// `contains` filter would otherwise leak the value one guess at a time. An object's owner may read
// its `ownerReadable` properties on their own objects. Governed metrics still compute over masked
// properties: a metric is an approved aggregate, never a row value.

import type { Actor } from "./actions.js";
import type { AggregateOptions, AggregateRow, Direction, Neighbour, OntologyEngine, SearchQuery, TraversalHit } from "./engine.js";
import type { ObjectType, OntologyRegistry, PropertyDefinition } from "./registry.js";
import type { ObjectInstance } from "./store.js";

/** An actor asked to read, filter, sort or group on a property its roles do not cover. */
export class OntologyAccessError extends Error {
  constructor(public readonly errors: string[]) {
    super(errors.join("; "));
    this.name = "OntologyAccessError";
  }
}

/** An object as one actor may see it. `masked` lists the properties withheld from this actor, if any. */
export type MaskedObject = ObjectInstance & { masked?: string[] };

function hasRole(actor: Actor, roles: string[]): boolean {
  return roles.some((r) => actor.roles.includes(r));
}

function canRead(t: ObjectType, def: PropertyDefinition, actor: Actor, obj?: ObjectInstance): boolean {
  if (!def.readRoles) return true;
  if (hasRole(actor, def.readRoles)) return true;
  if (obj && def.ownerReadable && t.ownerProperty) {
    const owner = obj.properties[t.ownerProperty];
    return typeof owner === "string" && owner.length > 0 && owner === actor.id;
  }
  return false;
}

/** Properties of `typeName` this actor may not read on objects it does not own. */
export function restrictedProperties(registry: OntologyRegistry, typeName: string, actor: Actor): string[] {
  const t = registry.requireObjectType(typeName);
  return Object.entries(t.properties)
    .filter(([, d]) => !canRead(t, d, actor))
    .map(([p]) => p)
    .sort();
}

/** Copy of `obj` with every property this actor may not read removed. */
export function maskObject(registry: OntologyRegistry, obj: ObjectInstance, actor: Actor): MaskedObject {
  const t = registry.getObjectType(obj.type);
  // Unknown types (should not exist in a validated store) fail closed: identity only.
  if (!t) return { ...obj, properties: {}, masked: Object.keys(obj.properties).sort() };
  const properties: Record<string, unknown> = {};
  const masked: string[] = [];
  for (const [k, v] of Object.entries(obj.properties)) {
    const def = Object.hasOwn(t.properties, k) ? t.properties[k] : undefined;
    if (def && !canRead(t, def, actor, obj)) masked.push(k);
    else properties[k] = v;
  }
  return masked.length ? { ...obj, properties, masked: masked.sort() } : { ...obj, properties };
}

/** Throws OntologyAccessError when the actor would filter, sort or group on a property it may not read. */
export function assertQueryable(registry: OntologyRegistry, typeName: string, props: Iterable<string>, actor: Actor): void {
  const restricted = new Set(restrictedProperties(registry, typeName, actor));
  const denied = [...new Set(props)].filter((p) => restricted.has(p)).sort();
  if (denied.length) {
    throw new OntologyAccessError(denied.map((p) => `actor '${actor.id}' may not query '${typeName}.${p}'`));
  }
}

/**
 * The engine's read surface with column-level policy applied for one actor at a time. Everything
 * people or agents read through the API goes through here; the raw engine stays for trusted code.
 */
export class OntologyReader {
  constructor(private readonly engine: OntologyEngine) {}

  private get registry(): OntologyRegistry {
    return this.engine.registry;
  }

  private mask(o: ObjectInstance, actor: Actor): MaskedObject {
    return maskObject(this.registry, o, actor);
  }

  getObject(objectRef: string, actor: Actor): MaskedObject | undefined {
    const o = this.engine.getObject(objectRef);
    return o ? this.mask(o, actor) : undefined;
  }

  search(q: SearchQuery, actor: Actor): { total: number; items: MaskedObject[] } {
    this.registry.requireObjectType(q.type);
    assertQueryable(this.registry, q.type, [...Object.keys(q.where ?? {}), ...(q.orderBy ? [q.orderBy.property] : [])], actor);
    const res = this.engine.search(q);
    return { total: res.total, items: res.items.map((o) => this.mask(o, actor)) };
  }

  neighbours(objectRef: string, opts: { linkType?: string; direction?: Direction }, actor: Actor): (Omit<Neighbour, "object"> & { object: MaskedObject })[] {
    return this.engine.neighbours(objectRef, opts).map((n) => ({ ...n, object: this.mask(n.object, actor) }));
  }

  traverse(start: string, opts: { linkTypes?: string[]; direction?: Direction; maxDepth?: number }, actor: Actor): (Omit<TraversalHit, "object"> & { object: MaskedObject })[] {
    return this.engine.traverse(start, opts).map((h) => ({ ...h, object: this.mask(h.object, actor) }));
  }

  /** Paths carry object references only, so nothing needs masking. */
  paths(from: string, to: string, opts: { linkTypes?: string[]; maxDepth?: number }): string[][] {
    return this.engine.paths(from, to, opts);
  }

  aggregate(metricName: string, opts: AggregateOptions | undefined, actor: Actor): AggregateRow[] {
    opts ??= {};
    const m = this.registry.getMetric(metricName);
    if (m) {
      // Malformed shapes fall through to the engine, which rejects them with a validation error.
      const props: string[] = opts.where !== null && typeof opts.where === "object" ? Object.keys(opts.where) : [];
      const gb = opts.groupBy;
      if (gb !== null && typeof gb === "object" && "property" in gb) props.push(gb.property);
      assertQueryable(this.registry, m.objectType, props, actor);
    }
    return this.engine.aggregate(metricName, opts);
  }
}
