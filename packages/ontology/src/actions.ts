// © Infinitum Corporation®. All rights reserved.
//
// Governed Action Types. An action is bound to an object type, takes typed parameters, is guarded
// by an RBAC/ABAC policy (including column-level protection) and preconditions, and produces a
// list of Changes. A dry run returns those changes without committing; a real run commits them
// all-or-nothing and appends a hash-chained audit entry. Denials are audited too.

import { canonicalJson, sha256Hex } from "@eidetic/contracts";
import { ref, type Change, type OntologyEngine } from "./engine.js";
import { checkValue, OntologyValidationError, PROPERTY_TYPES, type PropertyType } from "./registry.js";
import type { ObjectInstance, OntologyAuditEntry } from "./store.js";

export interface Actor {
  id: string;
  roles: string[];
  attributes?: Record<string, string>;
}

export interface ActionParameter {
  type: PropertyType;
  required?: boolean;
  description?: string;
}

export interface ActionPolicy {
  /** Actors holding any of these roles may run the action. */
  anyRole?: string[];
  /** ABAC: the actor whose id equals this property of the target may also run it. */
  ownerProperty?: string;
  /** ABAC: every listed actor attribute must equal the given value (or the target's property when the value starts with "$"). */
  requireAttributes?: Record<string, string>;
  /** Column-level: these properties may only be changed by the listed roles. */
  protectedProperties?: Record<string, string[]>;
}

export interface ActionContext {
  actor: Actor;
  params: Record<string, unknown>;
  target: ObjectInstance;
  engine: OntologyEngine;
  now: Date;
}

export interface ActionType {
  name: string;
  objectType: string;
  /** Parameter holding the id of the bound object. */
  targetParam: string;
  description: string;
  parameters: Record<string, ActionParameter>;
  policy: ActionPolicy;
  /** Each returns an error message when the action must not run. */
  preconditions?: ((ctx: ActionContext) => string | undefined)[];
  plan: (ctx: ActionContext) => Change[];
}

export type ActionStatus = "committed" | "dry_run" | "denied" | "invalid" | "precondition_failed";

export interface ActionResult {
  action: string;
  status: ActionStatus;
  errors: string[];
  changes: Change[];
  audit?: OntologyAuditEntry;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string; description?: string; items?: { type: string }; format?: string }>;
    required: string[];
    additionalProperties: false;
  };
}

const IDENT = /^[a-z][a-z0-9_]{0,63}$/;

function jsonSchemaType(t: PropertyType): { type: string; items?: { type: string }; format?: string } {
  switch (t) {
    case "integer":
      return { type: "integer" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "json":
      return { type: "object" };
    case "string[]":
      return { type: "array", items: { type: "string" } };
    case "datetime":
      return { type: "string", format: "date-time" };
    default:
      return { type: "string" };
  }
}

export class OntologyActions {
  private readonly actions = new Map<string, ActionType>();

  constructor(readonly engine: OntologyEngine) {}

  register(def: ActionType): ActionType {
    const errors: string[] = [];
    if (!def || typeof def !== "object") throw new OntologyValidationError(["action definition must be an object"]);
    if (!def.parameters || typeof def.parameters !== "object" || Array.isArray(def.parameters)) errors.push("action parameters must be an object");
    if (!def.policy || typeof def.policy !== "object") errors.push("action policy must be an object");
    if (typeof def.plan !== "function") errors.push("action plan must be a function");
    if (typeof def.name !== "string") errors.push("action name must be a string");
    if (typeof def.objectType !== "string") errors.push("action objectType must be a string");
    if (typeof def.targetParam !== "string") errors.push("action targetParam must be a string");
    if (typeof def.description !== "string") errors.push("action description must be a string");
    if (errors.length) throw new OntologyValidationError(errors);
    if (!def.description.trim()) errors.push("action description must not be blank");
    if (!IDENT.test(def.name)) errors.push(`action name '${def.name}' must be snake_case`);
    if (this.actions.has(def.name)) errors.push(`action '${def.name}' is already registered`);
    const t = this.engine.registry.getObjectType(def.objectType);
    if (!t) errors.push(`object type '${def.objectType}' is not registered`);
    const tp = def.parameters[def.targetParam];
    if (!tp || tp.type !== "string" || !tp.required) errors.push(`target parameter '${def.targetParam}' must be a required string parameter`);
    if (def.policy.anyRole !== undefined && (!Array.isArray(def.policy.anyRole) || def.policy.anyRole.some((r) => typeof r !== "string" || !r.trim()))) errors.push("action policy anyRole must be an array of non-empty strings");
    const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    if (def.policy.ownerProperty !== undefined && (typeof def.policy.ownerProperty !== "string" || !def.policy.ownerProperty.trim())) errors.push("action policy ownerProperty must be a non-empty string");
    if (def.policy.requireAttributes !== undefined && (!isPlain(def.policy.requireAttributes) || Object.entries(def.policy.requireAttributes).some(([k, v]) => !k.trim() || typeof v !== "string"))) errors.push("action policy requireAttributes must map non-empty attribute names to strings");
    if (def.policy.protectedProperties !== undefined && (!isPlain(def.policy.protectedProperties) || Object.values(def.policy.protectedProperties).some((v) => !Array.isArray(v) || v.some((r) => typeof r !== "string" || !r.trim())))) errors.push("action policy protectedProperties must map property names to arrays of non-empty role strings");
    if (def.preconditions !== undefined && (!Array.isArray(def.preconditions) || def.preconditions.some((f) => typeof f !== "function"))) errors.push("action preconditions must be an array of functions");
    for (const [p, d] of Object.entries(def.parameters)) {
      if (!d || typeof d !== "object") {
        errors.push(`parameter '${p}' must be an object`);
        continue;
      }
      if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(p)) errors.push(`parameter name '${p}' is invalid`);
      if (d.required !== undefined && typeof d.required !== "boolean") errors.push(`parameter '${p}' required must be a boolean`);
      if (d.description !== undefined && typeof d.description !== "string") errors.push(`parameter '${p}' description must be a string`);
      if (!(PROPERTY_TYPES as readonly string[]).includes(d.type)) errors.push(`parameter '${p}' has unknown type '${d.type}'`);
    }
    if (t) {
      if (def.policy.ownerProperty && !Object.hasOwn(t.properties, def.policy.ownerProperty)) errors.push(`owner property '${def.policy.ownerProperty}' is not a property of '${t.name}'`);
      else if (def.policy.ownerProperty && t.properties[def.policy.ownerProperty]?.type !== "string") errors.push(`owner property '${def.policy.ownerProperty}' of '${t.name}' must be a string property (it is compared with the actor id)`);
      for (const v of Object.values(isPlain(def.policy.requireAttributes) ? def.policy.requireAttributes : {})) if (typeof v === "string" && v.startsWith("$") && !Object.hasOwn(t.properties, v.slice(1))) errors.push(`requireAttributes reference '${v}' is not a property of '${t.name}'`);
      for (const p of Object.keys(def.policy.protectedProperties ?? {})) if (!Object.hasOwn(t.properties, p)) errors.push(`protected property '${p}' is not a property of '${t.name}'`);
    }
    if (!def.policy.anyRole?.length && !def.policy.ownerProperty) errors.push(`action '${def.name}' needs anyRole or ownerProperty; ungoverned actions are not allowed`);
    if (errors.length) throw new OntologyValidationError(errors);
    this.actions.set(def.name, def);
    return def;
  }

  get(name: string): ActionType | undefined {
    return this.actions.get(name);
  }

  list(): ActionType[] {
    return [...this.actions.values()];
  }

  /** MCP-style tool descriptors so agents can discover and call actions. */
  describe(): ToolDescriptor[] {
    return this.list().map((a) => ({
      name: `ontology.action.${a.name}`,
      description: `${a.description} (bound to ${a.objectType}; set dryRun to preview)`,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(Object.entries(a.parameters).map(([k, p]) => [k, { ...jsonSchemaType(p.type), ...(p.description ? { description: p.description } : {}) }])),
        required: Object.entries(a.parameters).filter(([, p]) => p.required).map(([k]) => k),
        additionalProperties: false,
      },
    }));
  }

  validateParameters(a: ActionType, params: Record<string, unknown>): string[] {
    if (!params || typeof params !== "object" || Array.isArray(params)) return ["parameters must be an object"];
    const errors: string[] = [];
    for (const k of Object.keys(params)) if (!Object.hasOwn(a.parameters, k)) errors.push(`unknown parameter '${k}'`);
    for (const [k, p] of Object.entries(a.parameters)) {
      const v = params[k];
      if (v === undefined || v === null) {
        if (p.required) errors.push(`missing required parameter '${k}'`);
      } else if (!checkValue(p.type, v)) errors.push(`parameter '${k}' must be ${p.type}`);
    }
    return errors;
  }

  /** Returns the reasons the actor may not run the action on the target (empty = allowed). */
  authorize(a: ActionType, actor: Actor, target: ObjectInstance, changes: Change[] = []): string[] {
    const reasons: string[] = [];
    const roles = new Set(actor.roles);
    const byRole = (a.policy.anyRole ?? []).some((r) => roles.has(r));
    const byOwner = a.policy.ownerProperty !== undefined && target.properties[a.policy.ownerProperty] === actor.id;
    if (!byRole && !byOwner) {
      reasons.push(`actor '${actor.id}' needs one of roles [${(a.policy.anyRole ?? []).join(", ")}]${a.policy.ownerProperty ? ` or to own the ${a.objectType}` : ""}`);
    }
    for (const [attr, expected] of Object.entries(a.policy.requireAttributes ?? {})) {
      const want = expected.startsWith("$") ? (Object.hasOwn(target.properties, expected.slice(1)) ? target.properties[expected.slice(1)] : undefined) : expected;
      if (actor.attributes?.[attr] === undefined || actor.attributes[attr] !== want) reasons.push(`attribute '${attr}' does not match`);
    }
    const targetRef = ref(target.type, target.id);
    for (const c of changes) {
      if (c.op !== "update") continue;
      const changedType = c.ref === targetRef ? target.type : c.ref.slice(0, c.ref.indexOf(":"));
      if (changedType !== a.objectType) continue;
      for (const prop of Object.keys(c.set)) {
        const allowed = a.policy.protectedProperties && Object.hasOwn(a.policy.protectedProperties, prop) ? a.policy.protectedProperties[prop] : undefined;
        if (allowed && !allowed.some((r) => roles.has(r))) reasons.push(`property '${prop}' may only be changed by [${allowed.join(", ")}]`);
      }
    }
    return reasons;
  }

  run(name: string, input: { actor: Actor; params: Record<string, unknown>; dryRun?: boolean }): ActionResult {
    const a = this.actions.get(name);
    const result = (status: ActionStatus, errors: string[], changes: Change[] = [], audit?: OntologyAuditEntry): ActionResult => ({ action: name, status, errors, changes, ...(audit ? { audit } : {}) });
    if (!a) return result("invalid", [`action '${name}' is not registered`]);
    if (!input || typeof input !== "object") return result("denied", ["an authenticated actor is required"]);
    if (!input.actor || typeof input.actor.id !== "string" || !input.actor.id || !Array.isArray(input.actor.roles) || input.actor.roles.some((r) => typeof r !== "string")) return result("denied", ["an authenticated actor is required"]);
    const paramErrors = this.validateParameters(a, input.params);
    if (paramErrors.length) return result("invalid", paramErrors);
    const targetRef = ref(a.objectType, String(input.params[a.targetParam]));
    const target = this.engine.getObject(targetRef);
    if (!target) return result("invalid", [`'${targetRef}' does not exist`]);
    const ctx: ActionContext = { actor: input.actor, params: input.params, target, engine: this.engine, now: this.engine.now() };
    const payloadHash = sha256Hex(canonicalJson({ params: input.params }));

    const preAuth = this.authorize(a, input.actor, target);
    if (preAuth.length) return this.deny(a, input, targetRef, payloadHash, preAuth);
    for (const pre of a.preconditions ?? []) {
      let msg: string | undefined;
      try {
        msg = pre(ctx);
      } catch (err) {
        return result("invalid", err instanceof OntologyValidationError ? err.errors : [err instanceof Error ? err.message : String(err)]);
      }
      if (msg && typeof (msg as unknown as { then?: unknown }).then === "function") {
        void Promise.resolve(msg).catch(() => undefined);
        return result("invalid", [`action '${a.name}' precondition must be synchronous`]);
      }
      if (msg) return result("precondition_failed", [String(msg)]);
    }
    let changes: Change[];
    try {
      changes = a.plan(ctx);
    } catch (err) {
      return result("invalid", err instanceof OntologyValidationError ? err.errors : [err instanceof Error ? err.message : String(err)]);
    }
    if (changes && typeof (changes as unknown as { then?: unknown }).then === "function") {
      void Promise.resolve(changes).catch(() => undefined);
      return result("invalid", [`action '${a.name}' plan must be synchronous`]);
    }
    if (!Array.isArray(changes) || changes.some((c) => !c || typeof c !== "object" || !["create", "update", "link", "unlink"].includes(c.op) || (c.op === "update" && (typeof c.ref !== "string" || !c.set || typeof c.set !== "object" || Array.isArray(c.set))) || (c.op === "create" && (typeof c.type !== "string" || !c.properties || typeof c.properties !== "object" || Array.isArray(c.properties))) || ((c.op === "link" || c.op === "unlink") && (typeof c.linkType !== "string" || typeof c.source !== "string" || typeof c.target !== "string")))) {
      return result("invalid", [`action '${a.name}' plan returned malformed changes`]);
    }
    const colAuth = this.authorize(a, input.actor, target, changes);
    if (colAuth.length) return this.deny(a, input, targetRef, payloadHash, colAuth);
    const planErrors = this.engine.planChanges(changes);
    if (planErrors.length) return result("invalid", planErrors, changes);
    if (input.dryRun) return result("dry_run", [], changes);

    this.engine.applyChanges(changes);
    this.engine.lineage.addEdge(`agent:${input.actor.id}`, targetRef, `action:${a.name}`);
    const audit = this.engine.appendAudit({ actorId: input.actor.id, action: a.name, outcome: "committed", target: targetRef, payloadHash, changes });
    return result("committed", [], changes, audit);
  }

  private deny(a: ActionType, input: { actor: Actor; dryRun?: boolean }, targetRef: string, payloadHash: string, reasons: string[]): ActionResult {
    const audit = input.dryRun
      ? undefined
      : this.engine.appendAudit({ actorId: input.actor.id, action: a.name, outcome: "denied", target: targetRef, payloadHash, changes: [], reason: reasons.join("; ") });
    return { action: a.name, status: "denied", errors: reasons, changes: [], ...(audit ? { audit } : {}) };
  }
}
