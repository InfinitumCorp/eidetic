// © Infinitum Corporation®. All rights reserved.
//
// Ontology registry: the one place that says what an object is, how objects connect and how a
// metric is computed. Everything is validated on registration; a changed definition bumps the
// schema version and the change is kept in the type's history.

import { canonicalJson } from "@eidetic/contracts";

export const PROPERTY_TYPES = ["string", "number", "integer", "boolean", "datetime", "json", "string[]"] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export interface PropertyDefinition {
  type: PropertyType;
  required?: boolean;
  description?: string;
  /** Column-level read policy: only actors holding one of these roles see (or filter, sort, group on) this property. */
  readRoles?: string[];
  /** With the type's ownerProperty: the object's owner may also read this property on their own objects. */
  ownerReadable?: boolean;
}

export interface ObjectTypeDefinition {
  name: string;
  primaryKey: string;
  properties: Record<string, PropertyDefinition>;
  /** Property holding the id of the actor that owns an object (used by ownerReadable). */
  ownerProperty?: string;
  description?: string;
  tags?: string[];
  metadata?: Record<string, string>;
}

export interface SchemaChange {
  version: number;
  at: string;
  change: string;
}

export interface ObjectType extends ObjectTypeDefinition {
  schemaVersion: number;
  deprecated?: { reason: string; replacedBy?: string; at: string };
  history: SchemaChange[];
}

export const CARDINALITIES = ["one-to-one", "one-to-many", "many-to-one", "many-to-many"] as const;
export type Cardinality = (typeof CARDINALITIES)[number];

export interface LinkType {
  name: string;
  sourceType: string;
  targetType: string;
  cardinality: Cardinality;
  description?: string;
}

export const AGGREGATIONS = ["count", "sum", "avg", "min", "max", "ratio"] as const;
export type Aggregation = (typeof AGGREGATIONS)[number];

/** How a raw property value becomes the number that is aggregated. */
export type MetricTransform = "value" | "age_days";

export interface MetricDefinition {
  name: string;
  objectType: string;
  aggregation: Aggregation;
  /** Property aggregated by sum/avg/min/max. */
  property?: string;
  transform?: MetricTransform;
  /** ratio = sum(numerator) / sum(denominator). */
  numerator?: string;
  denominator?: string;
  /** Only objects matching every condition here are counted. */
  filter?: Record<string, Condition>;
  unit?: string;
  description?: string;
}

export type Scalar = string | number | boolean;
export type Condition =
  | Scalar
  | { eq?: Scalar; ne?: Scalar; gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string; in?: Scalar[]; contains?: string };

export class OntologyValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super(errors.join("; "));
    this.name = "OntologyValidationError";
  }
}

const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const IDENT = /^[a-z][a-zA-Z0-9_]{0,63}$/;

export interface ValidateOptions {
  /** Partial updates: required properties may be absent. */
  partial?: boolean;
}

export function checkValue(type: PropertyType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "datetime":
      return typeof value === "string" && !Number.isNaN(Date.parse(value));
    case "json":
      return value !== null && typeof value === "object";
    case "string[]":
      return Array.isArray(value) && value.every((v) => typeof v === "string");
  }
}

export class OntologyRegistry {
  private readonly objectTypes = new Map<string, ObjectType>();
  private readonly linkTypes = new Map<string, LinkType>();
  private readonly metrics = new Map<string, MetricDefinition>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  registerObjectType(def: ObjectTypeDefinition): ObjectType {
    const errors: string[] = [];
    if (!def || typeof def !== "object") throw new OntologyValidationError(["object type definition must be an object"]);
    if (typeof def.name !== "string" || !TYPE_NAME.test(def.name)) errors.push(`object type name '${String(def.name)}' must be PascalCase`);
    if (!def.properties || typeof def.properties !== "object") errors.push("properties must be an object");
    const props = def.properties ?? {};
    for (const [prop, pd] of Object.entries(props)) {
      if (!IDENT.test(prop)) errors.push(`property name '${prop}' must be camelCase or snake_case`);
      if (!pd || !(PROPERTY_TYPES as readonly string[]).includes(pd.type)) errors.push(`property '${prop}' has unknown type '${String(pd?.type)}'`);
      if (pd?.readRoles !== undefined) {
        if (!Array.isArray(pd.readRoles) || pd.readRoles.length === 0 || !pd.readRoles.every((r) => typeof r === "string" && r.length > 0)) {
          errors.push(`property '${prop}' readRoles must be a non-empty list of role names`);
        }
        if (prop === def.primaryKey) errors.push(`primary key '${prop}' cannot be read-restricted`);
      }
      if (pd?.ownerReadable !== undefined) {
        if (typeof pd.ownerReadable !== "boolean") errors.push(`property '${prop}' ownerReadable must be a boolean`);
        else if (pd.ownerReadable && !def.ownerProperty) errors.push(`property '${prop}' is ownerReadable but '${String(def.name)}' has no ownerProperty`);
      }
    }
    if (def.ownerProperty !== undefined) {
      const op = props[def.ownerProperty];
      if (!op) errors.push(`owner property '${String(def.ownerProperty)}' is not a declared property`);
      else if (op.type !== "string") errors.push(`owner property '${def.ownerProperty}' must be a string`);
      else if (op.readRoles) errors.push(`owner property '${def.ownerProperty}' cannot be read-restricted`);
    }
    const pk = props[def.primaryKey];
    if (!pk) errors.push(`primary key '${String(def.primaryKey)}' is not a declared property`);
    else {
      if (pk.type !== "string" && pk.type !== "integer") errors.push(`primary key '${def.primaryKey}' must be string or integer`);
      if (!pk.required) errors.push(`primary key '${def.primaryKey}' must be required`);
    }
    if (errors.length) throw new OntologyValidationError(errors);

    const at = this.clock().toISOString();
    const clean: ObjectTypeDefinition = {
      name: def.name,
      primaryKey: def.primaryKey,
      properties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { ...v, ...(v.readRoles ? { readRoles: [...v.readRoles] } : {}) }])),
      ...(def.ownerProperty !== undefined ? { ownerProperty: def.ownerProperty } : {}),
      ...(def.description !== undefined ? { description: def.description } : {}),
      ...(def.tags !== undefined ? { tags: [...def.tags] } : {}),
      ...(def.metadata !== undefined ? { metadata: { ...def.metadata } } : {}),
    };
    const existing = this.objectTypes.get(def.name);
    if (!existing) {
      const created: ObjectType = { ...clean, schemaVersion: 1, history: [{ version: 1, at, change: "registered" }] };
      this.objectTypes.set(def.name, created);
      return created;
    }
    if (existing.primaryKey !== clean.primaryKey) {
      throw new OntologyValidationError([`primary key of '${def.name}' cannot change (${existing.primaryKey} -> ${clean.primaryKey})`]);
    }
    const { schemaVersion: _v, history: _h, deprecated: _d, ...prev } = existing;
    if (canonicalJson(prev) === canonicalJson(clean)) return existing;
    const added = Object.keys(clean.properties).filter((p) => !Object.hasOwn(prev.properties, p));
    const removed = Object.keys(prev.properties).filter((p) => !Object.hasOwn(clean.properties, p));
    const retyped = Object.keys(clean.properties).filter((p) => Object.hasOwn(prev.properties, p) && canonicalJson(prev.properties[p]) !== canonicalJson(clean.properties[p]));
    const parts = [
      added.length ? `added ${added.join(",")}` : "",
      removed.length ? `removed ${removed.join(",")}` : "",
      retyped.length ? `changed ${retyped.join(",")}` : "",
    ].filter(Boolean);
    const version = existing.schemaVersion + 1;
    const updated: ObjectType = {
      ...clean,
      schemaVersion: version,
      ...(existing.deprecated ? { deprecated: existing.deprecated } : {}),
      history: [...existing.history, { version, at, change: parts.join("; ") || "metadata changed" }],
    };
    this.objectTypes.set(def.name, updated);
    return updated;
  }

  deprecateObjectType(name: string, reason: string, replacedBy?: string): ObjectType {
    const t = this.requireObjectType(name);
    if (replacedBy !== undefined && !this.objectTypes.has(replacedBy)) throw new OntologyValidationError([`replacement type '${replacedBy}' does not exist`]);
    const at = this.clock().toISOString();
    const updated: ObjectType = { ...t, deprecated: { reason, at, ...(replacedBy ? { replacedBy } : {}) } };
    this.objectTypes.set(name, updated);
    return updated;
  }

  getObjectType(name: string): ObjectType | undefined {
    return this.objectTypes.get(name);
  }

  requireObjectType(name: string): ObjectType {
    const t = this.objectTypes.get(name);
    if (!t) throw new OntologyValidationError([`object type '${name}' is not registered`]);
    return t;
  }

  listObjectTypes(): ObjectType[] {
    return [...this.objectTypes.values()];
  }

  registerLinkType(def: LinkType): LinkType {
    const errors: string[] = [];
    if (typeof def.name !== "string" || !IDENT.test(def.name)) errors.push(`link type name '${String(def.name)}' must be snake_case`);
    if (!this.objectTypes.has(def.sourceType)) errors.push(`source type '${def.sourceType}' is not registered`);
    if (!this.objectTypes.has(def.targetType)) errors.push(`target type '${def.targetType}' is not registered`);
    if (!(CARDINALITIES as readonly string[]).includes(def.cardinality)) errors.push(`unknown cardinality '${String(def.cardinality)}'`);
    const existing = this.linkTypes.get(def.name);
    if (existing && canonicalJson(existing) !== canonicalJson(def)) errors.push(`link type '${def.name}' is already registered with a different definition`);
    if (errors.length) throw new OntologyValidationError(errors);
    const clean: LinkType = { ...def };
    this.linkTypes.set(def.name, clean);
    return clean;
  }

  getLinkType(name: string): LinkType | undefined {
    return this.linkTypes.get(name);
  }

  requireLinkType(name: string): LinkType {
    const t = this.linkTypes.get(name);
    if (!t) throw new OntologyValidationError([`link type '${name}' is not registered`]);
    return t;
  }

  listLinkTypes(): LinkType[] {
    return [...this.linkTypes.values()];
  }

  registerMetric(def: MetricDefinition): MetricDefinition {
    const errors: string[] = [];
    if (typeof def.name !== "string" || !IDENT.test(def.name)) errors.push(`metric name '${String(def.name)}' must be snake_case`);
    const t = this.objectTypes.get(def.objectType);
    if (!t) errors.push(`object type '${def.objectType}' for metric '${def.name}' is not registered`);
    if (!(AGGREGATIONS as readonly string[]).includes(def.aggregation)) errors.push(`unknown aggregation '${String(def.aggregation)}'`);
    const numericProp = (p: string | undefined, role: string, allowDate: boolean) => {
      if (!t) return;
      if (!p) return errors.push(`${role} is required for aggregation '${def.aggregation}'`);
      const pd = Object.hasOwn(t.properties, p) ? t.properties[p] : undefined;
      if (!pd) return errors.push(`${role} '${p}' is not a property of '${t.name}'`);
      const ok = pd.type === "number" || pd.type === "integer" || (allowDate && pd.type === "datetime");
      if (!ok) errors.push(`${role} '${p}' must be numeric${allowDate ? " or datetime" : ""}`);
    };
    if (def.aggregation === "ratio") {
      numericProp(def.numerator, "numerator", false);
      numericProp(def.denominator, "denominator", false);
    } else if (def.aggregation !== "count") {
      numericProp(def.property, "property", def.transform === "age_days");
      if (t && def.property && def.transform === "age_days" && (Object.hasOwn(t.properties, def.property) ? t.properties[def.property] : undefined)?.type !== "datetime") {
        errors.push(`transform 'age_days' needs a datetime property`);
      }
    }
    if (t && def.filter) {
      for (const k of Object.keys(def.filter)) if (!Object.hasOwn(t.properties, k)) errors.push(`filter property '${k}' is not a property of '${t.name}'`);
    }
    const existing = this.metrics.get(def.name);
    if (existing && canonicalJson(existing) !== canonicalJson(def)) errors.push(`metric '${def.name}' already has a canonical definition`);
    if (errors.length) throw new OntologyValidationError(errors);
    const clean: MetricDefinition = { ...def };
    this.metrics.set(def.name, clean);
    return clean;
  }

  getMetric(name: string): MetricDefinition | undefined {
    return this.metrics.get(name);
  }

  listMetrics(): MetricDefinition[] {
    return [...this.metrics.values()];
  }

  /** Checks an object's properties against its type. Unknown properties are rejected. */
  validateObject(typeName: string, props: Record<string, unknown>, options: ValidateOptions = {}): string[] {
    const t = this.objectTypes.get(typeName);
    if (!t) return [`object type '${typeName}' is not registered`];
    if (!props || typeof props !== "object" || Array.isArray(props)) return ["properties must be an object"];
    const errors: string[] = [];
    for (const key of Object.keys(props)) if (!Object.hasOwn(t.properties, key)) errors.push(`unknown property '${key}' on '${typeName}'`);
    for (const [name, pd] of Object.entries(t.properties)) {
      const v = props[name];
      if (v === undefined || v === null) {
        if (pd.required && !options.partial) errors.push(`missing required property '${name}'`);
        continue;
      }
      if (!checkValue(pd.type, v)) errors.push(`property '${name}' must be ${pd.type}`);
    }
    return errors;
  }

  toJSON(): { objectTypes: ObjectType[]; linkTypes: LinkType[]; metrics: MetricDefinition[] } {
    return { objectTypes: this.listObjectTypes(), linkTypes: this.listLinkTypes(), metrics: this.listMetrics() };
  }
}
