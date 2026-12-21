// © Infinitum Corporation®. All rights reserved.

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import {
  COMPANY,
  CONTACT_EMAIL,
  CONTACT_PHONE,
  EideticError,
  isStorableText,
  isWellFormedJson,
  MIL_PRODUCT,
  PRODUCT,
  type Actor,
  type Role,
} from "@eidetic/contracts";
import { syntheticFixture } from "@eidetic/matcher";
import { seedSyntheticQueue, type EideticService, type Repositories } from "@eidetic/pipeline";
import { describeSiteAsset } from "@eidetic/geo";
import { SEAMS } from "@eidetic/seams";
import { MIL_PURPOSES } from "@eidetic/mil";
import type { ConjureRouteHandler } from "./conjure/conjure.mjs";
import type { GeoRoutingService } from "./geo-routing.js";
import type { OpenClawRouteHandler } from "./openclaw/openclaw.mjs";
import type { SearchRoutes } from "./search/search.mjs";
import type { EideticOntology } from "@eidetic/ontology";
import {
  createOntologyRoutes,
  searchBody as ontologySearchBody,
  neighboursBody as ontologyNeighboursBody,
  traverseBody as ontologyTraverseBody,
  pathsBody as ontologyPathsBody,
  aggregateBody as ontologyMetricBody,
  lineageBody as ontologyLineageBody,
  actionBody as ontologyActionBody,
  ingestBody as ontologyIngestBody,
  toolCallBody as ontologyToolCallBody,
  repairBody as ontologyRepairBody,
  restoreBody as ontologyRestoreBody,
} from "./ontology-routes.js";
import { buildOpenApi } from "./openapi.js";
import { createRequestLimiter } from "./rate-limit.js";

export const DEFAULT_ALLOWED_ORIGINS = [
  "http://127.0.0.1:43111",
  "http://localhost:43111",
  "http://127.0.0.1:43112",
  "http://localhost:43112",
];

/** Largest request body the API reads: a 512KB image, base64-encoded, plus the JSON around it. */
export const MAX_BODY_BYTES = 1024 * 1024;

const code = z.string().regex(/^[a-z][a-z0-9_]{2,64}$/);
const legalBasis = z.enum(["consent", "contract", "legal_obligation"]);
// Record attributes are short labels (employee id, department). A cap on how many and how long keeps a 1MB body of
// keys from being stored, sealed and written to the audit log.
const attributes = z
  .record(z.string().min(1).max(64), z.string().max(80))
  .refine((record) => Object.keys(record).length <= 32, { message: "At most 32 record attributes." })
  .optional();

const enrollBody = z.object({
  displayName: z.string().min(1).max(80),
  cid: z.string().regex(/^cid:\/\/infinitum\/[a-z0-9-]{3,80}$/).optional(),
  legalBasis,
  purposes: z
    .array(
      z.object({
        purposeCode: code,
        datasetIds: z.array(code).min(1).max(50),
        expiresAt: z.string().datetime({ offset: true }).optional(),
      }),
    )
    .min(1)
    .max(50),
  recordAttributes: attributes,
  fixtureId: z.string().regex(/^[a-z0-9-]{3,64}$/).optional(),
  imageBase64: z.string().max(700_000).optional(),
});

const renewBody = z.object({ expiresAt: z.string().datetime({ offset: true }).nullable() });

const searchBody = z.object({
  purposeCode: z.string().min(1).max(80),
  legalBasis,
  datasetId: z.string().min(1).max(80),
  edition: z.enum(["civilian", "business", "mil"]).default("business"),
  subjectCid: z.string().min(8).max(120).optional(),
  recordHints: attributes,
  fixtureId: z.string().regex(/^[a-z0-9-]{3,64}$/).optional(),
  imageBase64: z.string().max(700_000).optional(),
  routing: z
    .object({
      ip: z.string().min(1).max(64).optional(),
      domain: z.string().min(1).max(253).optional(),
    })
    .optional(),
});

const geoSettingsBody = z.object({ geoRouting: z.boolean() });
const geoLookupBody = z.object({
  ip: z.string().min(1).max(64).optional(),
  domain: z.string().min(1).max(253).optional(),
});

const purposeBody = z.object({
  code,
  title: z.string().min(3).max(80),
  description: z.string().min(8).max(400),
  edition: z.enum(["civilian", "business", "mil"]),
  legalBases: z.array(legalBasis).min(1).max(3),
  datasetIds: z.array(code).min(1).max(50),
  allowedRoles: z.array(z.enum(["admin", "operator", "reviewer", "auditor"])).min(1).max(4),
  active: z.boolean().default(true),
});

const decisionBody = z.object({
  decision: z.enum(["confirm", "reject", "inconclusive"]),
  selectedCid: z.string().min(8).max(120).optional(),
  notes: z.string().min(8).max(2000),
});

const biasBody = z.object({
  releaseId: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,64}$/),
  cases: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        group: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
        expectedCid: z.string().min(8).max(120).nullable(),
        predictedCid: z.string().min(8).max(120).nullable(),
        confidence: z.number().min(0).max(1),
      }),
    )
    .min(1)
    .max(500),
});

const biasFixtureBody = z.object({
  releaseId: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,64}$/),
  cases: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        fixtureId: z.string().regex(/^[a-z0-9-]{3,64}$/),
        expectedCid: z.string().min(8).max(120).nullable(),
        predictedCid: z.string().min(8).max(120).nullable(),
        confidence: z.number().min(0).max(1),
      }),
    )
    .min(1)
    .max(500),
});

/** How many decided reviews the queue lists when no ?limit= is given. */
export const DEFAULT_REVIEW_PAGE = 200;

const reviewsQuery = z.object({
  // Any other status value lists every status, as it always has.
  status: z
    .string()
    .optional()
    .transform((value) => (value === "pending" || value === "decided" ? value : undefined)),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

// A time with its zone, rewritten the way the log writes them so the two compare as text. A year outside 0000-9999
// would be written with a sign and sort wrongly, so it is refused.
const auditTime = z.iso
  .datetime({ offset: true, error: "Use an ISO time with a zone, such as 2026-01-31T00:00:00Z." })
  .transform((value) => new Date(value).toISOString())
  .refine((value) => /^\d{4}-/.test(value), "The year must be between 0000 and 9999.");

const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  // Capped at the largest exact integer: a larger value would fail the database's bigint cast as a 500, not a 422.
  before: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  action: z.string().regex(/^[a-z_]{1,40}$/).optional(),
  actor: z.string().min(1).max(300).optional(),
  from: auditTime.optional(),
  to: auditTime.optional(),
});

/** The request schemas the routes parse with. The OpenAPI document is generated from these, so it cannot drift. */
const usageQuery = z.object({ hours: z.coerce.number().int().min(1).max(2160).optional() });

export const REQUEST_SCHEMAS = {
  EnrollRequest: enrollBody,
  SearchRequest: searchBody,
  GeoRoutingSettings: geoSettingsBody,
  GeoLookupRequest: geoLookupBody,
  PurposeRequest: purposeBody,
  DecisionRequest: decisionBody,
  BiasEvaluationRequest: biasBody,
  BiasFixtureEvaluationRequest: biasFixtureBody,
  AuditQuery: auditQuery,
  ReviewsQuery: reviewsQuery,
  RenewalRequest: renewBody,
  UsageQuery: usageQuery,
  OntologySearchRequest: ontologySearchBody,
  OntologyNeighboursRequest: ontologyNeighboursBody,
  OntologyTraverseRequest: ontologyTraverseBody,
  OntologyPathsRequest: ontologyPathsBody,
  OntologyMetricRequest: ontologyMetricBody,
  OntologyLineageRequest: ontologyLineageBody,
  OntologyActionRequest: ontologyActionBody,
  OntologyIngestRequest: ontologyIngestBody,
  OntologyToolCallRequest: ontologyToolCallBody,
  OntologyRepairRequest: ontologyRepairBody,
  OntologyRestoreRequest: ontologyRestoreBody,
};

export interface AppDeps {
  service: EideticService;
  repos: Repositories;
  authenticate: (header: string | undefined) => Promise<Actor | { noRole: { cid: string } } | { unavailable: true } | null>;
  demoMode: boolean;
  matcherMode: string;
  milEnabled: boolean;
  dbPing: () => Promise<boolean>;
  adapters: Record<string, string>;
  geoRouting?: GeoRoutingService;
  /** @conjure live forecasts (prefix /v1/conjure). Off when unset and on MIL deployments. */
  conjure?: ConjureRouteHandler | null;
  /** @scalvs / @scalus: the SCALVS agent on an OpenClaw gateway (prefix /v1/openclaw). Off when unset and on MIL deployments. */
  openclaw?: OpenClawRouteHandler | null;
  /** One structured line per request. Unset means no access log (tests); main.ts writes JSON to stdout. */
  accessLog?: ((line: AccessLogLine) => void) | null;
  /** Browser origins allowed to call the API cross-origin. Defaults to the local desks. */
  allowedOrigins?: string[];
  /** Most requests one signed-in actor may make in a minute (REQUEST_LIMIT_PER_MINUTE). Unset or 0: no limit. */
  requestLimitPerMinute?: number;
  /** @search: Infinitum Search, a web answer with numbered sources (prefix /v1/search). Off when unset and on MIL deployments. */
  search?: SearchRoutes | null;
  /** Databricks-style ontology: governed objects, links, metrics, lineage and actions (prefix /v1/ontology). Off when unset. */
  ontology?: EideticOntology | null;
}

/**
 * What the access log records. `route` is the route pattern (/v1/subjects/:cid), never the raw path, so subject
 * CIDs and query strings stay out of process logs. No headers, bodies, or tokens.
 */
export interface AccessLogLine {
  level: "info";
  msg: "request";
  requestId: string;
  method: string;
  route: string;
  status: number;
  ms: number;
  actorId: string | null;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Standard base64: whole groups of four, then an optional last group, padded or not. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;

type Variables = { actor: Actor; requestId: string };

export function createApp(deps: AppDeps): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  // Every response carries X-Request-Id: the caller's own if it is well formed, otherwise a new one.
  // Error bodies repeat it, so a person can quote it and an operator can find the matching log line.
  app.use("*", async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
    c.set("requestId", requestId);
    const started = performance.now();
    await next();
    c.res.headers.set("X-Request-Id", requestId);
    deps.accessLog?.({
      level: "info",
      msg: "request",
      requestId,
      method: c.req.method,
      route: c.req.routePath === "/*" ? "(unmatched)" : c.req.routePath,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
      actorId: c.get("actor")?.id ?? null,
    });
  });
  const allowedOrigins = new Set(deps.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS);
  const limiter = deps.requestLimitPerMinute ? createRequestLimiter({ perMinute: deps.requestLimitPerMinute }) : null;
  app.use("*", secureHeaders({ crossOriginResourcePolicy: "same-site" }));
  app.use(
    "*",
    cors({
      origin: (origin) => (origin && allowedOrigins.has(origin) ? origin : ""),
      allowHeaders: ["Authorization", "Content-Type", "X-Request-Id"],
      exposeHeaders: ["X-Request-Id"],
    }),
  );
  // Subject, review and audit responses must not sit in browser or proxy caches. It runs first, so the
  // size and address refusals below carry the header too.
  app.use("/v1/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) =>
        c.json({ error: { code: "VALIDATION", message: "Request body is larger than 1MB.", matchRan: false, requestId: c.get("requestId") } }, 413),
    }),
  );
  // A path or query that decodes to text PostgreSQL cannot store (a NUL from %00) would fail the store read as a 500.
  // Nothing can be stored under such a name, so the request is refused before any store sees it.
  app.use("/v1/*", async (c, next) => {
    if (!isStorableUrl(c.req.url)) {
      return c.json(
        { error: { code: "VALIDATION", message: "The request address has a character that cannot be stored.", matchRan: false, requestId: c.get("requestId") } },
        422,
      );
    }
    return next();
  });

  app.get("/v1/health", async (c) => {
    const db = await deps.dbPing();
    return c.json(
      {
        ok: db,
        product: PRODUCT,
        company: COMPANY,
        phone: CONTACT_PHONE,
        email: CONTACT_EMAIL,
        matcher: deps.matcherMode,
        demoMode: deps.demoMode,
        milEnabled: deps.milEnabled,
        db: db ? "ok" : "down",
      },
      db ? 200 : 503,
    );
  });

  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/v1/health") return next();
    const actor = await deps.authenticate(c.req.header("authorization"));
    if (!actor) {
      return c.json(
        {
          error: {
            code: "UNAUTHENTICATED",
            message: "Sign in with Cumulus ID.",
            matchRan: false,
            requestId: c.get("requestId"),
          },
        },
        401,
      );
    }
    if ("unavailable" in actor) {
      // The identity issuer could not be reached. The person is not signed out, so this is not a 401.
      c.header("Retry-After", "5");
      return c.json(
        {
          error: {
            code: "SIGN_IN_UNAVAILABLE",
            message: "Sign-in could not be checked right now. Try again in a moment.",
            matchRan: false,
            requestId: c.get("requestId"),
          },
        },
        503,
      );
    }
    if ("noRole" in actor) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: `Cumulus ID ${actor.noRole.cid} has no ei·det·ic™ role. Ask an admin to add it.`,
            matchRan: false,
            requestId: c.get("requestId"),
          },
        },
        403,
      );
    }
    // Requests per signed-in actor in a minute. Health and the signed-out refusals above are not counted.
    if (limiter) {
      const decision = limiter.take(actor.id);
      if (!decision.allowed) {
        c.header("Retry-After", String(decision.retryAfterSeconds));
        return c.json(
          {
            error: {
              code: "RATE_LIMITED",
              message: "Too many requests in a minute. Wait a moment and try again.",
              matchRan: false,
              requestId: c.get("requestId"),
            },
          },
          429,
        );
      }
    }
    c.set("actor", actor);
    return next();
  });

  // Text the actor sends to an outside assistant is audited (who and where; never the text) before it leaves,
  // so the assistants are not an unrecorded way out of the desk.
  const auditAssistant = (c: { get: (key: "actor") => Actor }, assistant: "@scalvs" | "@search" | "@conjure") =>
    deps.service.recordAssistantCall(c.get("actor"), assistant);

  // Who is signed in, and with which role. The desks use it to show the right controls.
  app.get("/v1/me", (c) => c.json({ actor: c.get("actor"), demoMode: deps.demoMode }));

  // "@conjure <question>" from the operator consoles: a live Conjure forecast.
  // Only the text the actor sends goes to Conjure; no subject, template or match data.
  app.on(["GET", "POST"], ["/v1/conjure", "/v1/conjure/*"], async (c) => {
    if (deps.milEnabled) {
      return c.json({ error: { code: "CONJURE_UNAVAILABLE", message: "@conjure is not available on MIL deployments.", matchRan: false, requestId: c.get("requestId") } }, 403);
    }
    if (deps.conjure && c.req.method === "POST") await auditAssistant(c, "@conjure");
    const res = deps.conjure ? await deps.conjure(c.req.raw, { user: c.get("actor").id }) : null;
    return res ?? c.json({ error: { code: "CONJURE_UNAVAILABLE", message: "@conjure is not configured here.", matchRan: false, requestId: c.get("requestId") } }, 503);
  });

  // "@scalvs <task>" (or "@scalus") from the operator consoles: the SCALVS agent on OpenClaw answers.
  // Same rule as @conjure: only the text the actor sends goes out; no subject, template or match data.
  app.on(["GET", "POST"], "/v1/openclaw", async (c) => {
    if (deps.milEnabled) {
      return c.json({ error: { code: "SCALVS_UNAVAILABLE", message: "@scalvs is not available on MIL deployments.", matchRan: false, requestId: c.get("requestId") } }, 403);
    }
    if (deps.openclaw && c.req.method === "POST") await auditAssistant(c, "@scalvs");
    const res = deps.openclaw ? await deps.openclaw(c.req.raw, { user: c.get("actor").id }) : null;
    return res ?? c.json({ error: { code: "SCALVS_UNAVAILABLE", message: "@scalvs is not configured here.", matchRan: false, requestId: c.get("requestId") } }, 503);
  });

  // "@search <question>" from the operator consoles: Infinitum Search reads the public web and answers
  // with numbered sources. Only the question the actor types goes out; never subject, template or match data.
  app.on(["GET", "POST"], "/v1/search", async (c) => {
    if (deps.milEnabled) {
      return c.json({ error: { code: "SEARCH_UNAVAILABLE", message: "@search is not available on MIL deployments.", matchRan: false, requestId: c.get("requestId") } }, 403);
    }
    if (deps.search && c.req.method === "POST") await auditAssistant(c, "@search");
    const res = deps.search ? await deps.search(c.req.raw, { user: c.get("actor").id }) : null;
    return res ?? c.json({ error: { code: "SEARCH_UNAVAILABLE", message: "@search is not configured here.", matchRan: false, requestId: c.get("requestId") } }, 503);
  });

  // The ontology query and governed action surface, for the desks and for AI agents (MCP-style tools).
  if (deps.ontology) {
    app.route("/v1/ontology", createOntologyRoutes(deps.ontology));
  } else {
    app.all("/v1/ontology/*", (c) =>
      c.json({ error: { code: "ONTOLOGY_UNAVAILABLE", message: "The ontology is not configured here.", matchRan: false, requestId: c.get("requestId") } }, 503),
    );
  }

  app.get("/v1/edition", (c) =>
    c.json({
      product: PRODUCT,
      company: COMPANY,
      mil: {
        product: MIL_PRODUCT,
        enabled: deps.milEnabled,
        workflows: deps.milEnabled ? "personnel_identity" : "disabled",
        purposes: deps.milEnabled ? MIL_PURPOSES.map((purpose) => purpose.code) : [],
        humanReview: true,
        biometricProcessing: "sealed_store",
      },
      adapters: deps.geoRouting
        ? { ...deps.adapters, geoRouting: deps.geoRouting.active() ? "v2fly" : "off" }
        : deps.adapters,
    }),
  );

  app.get("/v1/settings/geo-routing", (c) => c.json(deps.geoRouting?.read() ?? geoRoutingOff()));
  app.put("/v1/settings/geo-routing", async (c) => {
    if (c.get("actor").role !== "admin") {
      throw new EideticError("FORBIDDEN", "Only an admin can change geo routing.", 403, false);
    }
    if (!deps.geoRouting) {
      throw new EideticError("POLICY_UNAVAILABLE", "Geo routing settings are not configured on this process.", 501, false);
    }
    const body = parse(geoSettingsBody, await readJson(c));
    const geo = deps.geoRouting;
    const unsaved = (error: unknown) => {
      console.error(JSON.stringify({ level: "error", msg: "geo routing settings could not be saved", error: error instanceof Error ? error.name : typeof error }));
      return new EideticError("POLICY_UNAVAILABLE", "Geo routing settings could not be saved. Nothing changed.", 503, false);
    };
    const previous = geo.read().geoRouting;
    let view: ReturnType<GeoRoutingService["write"]>;
    try {
      view = geo.write(body.geoRouting);
    } catch (error) {
      throw unsaved(error);
    }
    // The settings file is not part of the database transaction: the change is written first, then recorded. If it
    // cannot be recorded, the previous value is put back, so no change is live without its audit entry.
    try {
      await deps.service.recordSettingsChange(c.get("actor"), "geoRouting", body.geoRouting);
    } catch (error) {
      try {
        geo.write(previous);
      } catch (restoreError) {
        console.error(JSON.stringify({ level: "error", msg: "geo routing setting changed without an audit entry", error: restoreError instanceof Error ? restoreError.name : typeof restoreError }));
        throw error;
      }
      throw unsaved(error);
    }
    return c.json(view);
  });
  app.post("/v1/geo/lookup", async (c) => {
    if (c.get("actor").role !== "admin") {
      throw new EideticError("FORBIDDEN", "Only an admin can look up a geo routing label.", 403, false);
    }
    if (!deps.geoRouting?.active()) {
      throw new EideticError("FORBIDDEN", "Geo routing is off. Country and site-category labels stay unused.", 403, false);
    }
    const body = parse(geoLookupBody, await readJson(c));
    if (!body.ip && !body.domain) {
      throw new EideticError("VALIDATION", "Provide an IP address or a domain.", 422, false);
    }
    const note = deps.geoRouting.lookup(body);
    return c.json(note ?? { countryCode: null, categories: [], usedForIdentityMatch: false });
  });

  // This API, described as OpenAPI 3.1. Generated from the same schemas the routes validate with.
  app.get("/v1/openapi.json", (c) => c.json(buildOpenApi(REQUEST_SCHEMAS)));
  app.get("/v1/seams", (c) => c.json({ seams: SEAMS }));
  app.get("/v1/sites/:assetId", (c) => c.json(describeSiteAsset(c.req.param("assetId"))));
  app.get("/v1/purposes", async (c) => c.json({ purposes: await deps.service.listPurposes() }));
  app.post("/v1/purposes", async (c) => {
    const body = parse(purposeBody, await readJson(c));
    const purpose = await deps.service.createPurpose(c.get("actor"), { ...body, active: body.active ?? true });
    return c.json({ purpose }, 201);
  });

  app.get("/v1/subjects", async (c) => {
    allow(c.get("actor"), ["admin", "auditor"], "Only an admin or an auditor can view the subject list.");
    return c.json({ subjects: await deps.service.listSubjects() });
  });
  app.post("/v1/subjects", async (c) => {
    const body = parse(enrollBody, await readJson(c));
    const image = probeBytes(body.fixtureId, body.imageBase64, deps.demoMode);
    const enrolled = await deps.service.enroll({ actor: c.get("actor"), ...body, image });
    return c.json(enrolled, 201);
  });
  // Subject access request: one person's consents and audit activity. The export is itself audited.
  app.get("/v1/subjects/:cid/access-report", async (c) =>
    c.json(await deps.service.subjectAccess(c.get("actor"), c.req.param("cid"))),
  );
  // A new signed receipt with a later expiry for one purpose. Same datasets and legal basis as the grant it renews.
  app.post("/v1/subjects/:cid/consents/:purposeCode/renew", async (c) => {
    const body = parse(renewBody, await readJson(c));
    const subject = await deps.service.renewConsent(c.get("actor"), c.req.param("cid"), c.req.param("purposeCode"), body.expiresAt);
    return c.json({ subject });
  });

  app.post("/v1/subjects/:cid/withdraw", async (c) => {
    const subject = await deps.service.withdraw(c.get("actor"), c.req.param("cid"));
    return c.json({ subject });
  });
  // Right to erasure: withdraws everything, purges the sealed template and removes the name and attributes. Admin only.
  app.post("/v1/subjects/:cid/erase", async (c) => {
    const subject = await deps.service.eraseSubject(c.get("actor"), c.req.param("cid"));
    return c.json({ subject });
  });
  // Withdraw consent for one purpose. Withdrawing the last one is a full withdrawal and purges the template.
  app.post("/v1/subjects/:cid/consents/:purposeCode/withdraw", async (c) => {
    const subject = await deps.service.withdrawPurpose(c.get("actor"), c.req.param("cid"), c.req.param("purposeCode"));
    return c.json({ subject });
  });

  // Purge sealed templates for subjects whose consent has all lapsed. Admin only, audited per subject.
  app.post("/v1/consents/sweep", async (c) => c.json(await deps.service.sweepLapsedConsent(c.get("actor"))));

  // The caller's own search allowance for the rolling hour. Says nothing about other accounts.
  app.get("/v1/searches/allowance", async (c) => c.json(await deps.service.searchAllowance(c.get("actor"))));

  app.post("/v1/searches", async (c) => {
    const body = parse(searchBody, await readJson(c));
    const image = probeBytes(body.fixtureId, body.imageBase64, deps.demoMode);
    const result = await deps.service.search({
      actor: c.get("actor"),
      purposeCode: body.purposeCode,
      legalBasis: body.legalBasis,
      datasetId: body.datasetId,
      edition: body.edition ?? "business",
      subjectCid: body.subjectCid,
      recordHints: body.recordHints,
      routing: body.routing,
      image,
    });
    return c.json(result, 201);
  });

  // Newest first. ?status=pending|decided, ?limit= (1-500). The pending queue is whole unless a limit is asked for;
  // decided and unfiltered lists default to the newest 200, so years of history are not read on every desk refresh.
  app.get("/v1/reviews", async (c) => {
    const query = parse(reviewsQuery, c.req.query());
    const actor = c.get("actor");
    const limit = query.limit ?? (query.status === "pending" ? undefined : DEFAULT_REVIEW_PAGE);
    // An operator sees only the reviews for searches they ran.
    const reviews = await deps.service.listReviews(query.status, {
      limit,
      searchedBy: actor.role === "operator" ? actor.id : undefined,
    });
    return c.json({ reviews });
  });
  app.get("/v1/reviews/:id", async (c) => {
    const actor = c.get("actor");
    const review = await deps.service.getReview(c.req.param("id"), actor.role);
    if (actor.role === "operator" && review.searchedBy.id !== actor.id) {
      throw new EideticError("NOT_FOUND", "That review is not on the desk.", 404, false);
    }
    return c.json(review);
  });
  app.post("/v1/reviews/:id/decide", async (c) => {
    const body = parse(decisionBody, await readJson(c));
    const result = await deps.service.decide({ actor: c.get("actor"), reviewId: c.req.param("id"), ...body });
    return c.json(result);
  });

  // Newest first. ?limit= (1-500, default 50), ?before=<seq> for the next page. Filters: ?action=, ?actor= (an actor
  // id), ?from= (recorded at or after) and ?to= (recorded before). Keep the filters on every page.
  app.get("/v1/audit", async (c) => {
    allow(c.get("actor"), ["admin", "auditor"], "Only an admin or an auditor can view the audit log.");
    const query = parse(auditQuery, c.req.query());
    return c.json(
      await deps.service.pageAudit({
        limit: query.limit,
        beforeSeq: query.before,
        action: query.action,
        actorId: query.actor,
        recordedFrom: query.from,
        recordedBefore: query.to,
      }),
    );
  });
  // Re-verifies every entry and checkpoint, so it is as costly as the log is long: admins and auditors only.
  app.get("/v1/audit/verify", async (c) => {
    allow(c.get("actor"), ["admin", "auditor"], "Only an admin or an auditor can verify the audit log.");
    return c.json(await deps.service.verifyAudit());
  });
  // The whole log as a signed export, verifiable offline with `pnpm audit:verify -- --file`. The export is audited.
  app.get("/v1/audit/export", async (c) => {
    const document = await deps.service.exportAudit(c.get("actor"));
    c.header("Content-Disposition", `attachment; filename="eidetic-audit-${new Date().toISOString().slice(0, 10)}.json"`);
    return c.json(document);
  });

  // Usage over the last ?hours= (1-2160, default 24): searches run and refused, refusal codes, review decisions.
  app.get("/v1/stats/usage", async (c) => {
    const query = parse(usageQuery, c.req.query());
    return c.json(await deps.service.usageStats(c.get("actor"), query.hours));
  });

  app.post("/v1/bias/fixture-evaluations", async (c) => {
    const body = parse(biasFixtureBody, await readJson(c));
    return c.json(await deps.service.runFixtureBias(c.get("actor"), body.releaseId, body.cases), 201);
  });
  app.post("/v1/bias/evaluations", async (c) => {
    const body = parse(biasBody, await readJson(c));
    const report = await deps.service.runBias(c.get("actor"), body.releaseId, body.cases);
    return c.json(report, 201);
  });
  app.get("/v1/bias/evaluations/:releaseId", async (c) => {
    allow(c.get("actor"), ["admin", "auditor"], "Only an admin or an auditor can view a bias report.");
    return c.json(await deps.service.getBias(c.req.param("releaseId")));
  });

  app.post("/v1/demo/seed", async (c) => {
    if (!deps.demoMode) {
      throw new EideticError("FORBIDDEN", "Synthetic demo seed is disabled while DEMO_MODE is false.", 403, false);
    }
    const actor = c.get("actor");
    if (actor.role !== "admin") {
      throw new EideticError("FORBIDDEN", "An admin actor has to start the synthetic demo.", 403, false);
    }
    const operator = await deps.repos.actors.get("actor-operator");
    if (!operator) throw new EideticError("POLICY_UNAVAILABLE", "Demo operator is not seeded.", 500, false);
    const seeded = await seedSyntheticQueue(deps.service, { admin: actor, operator });
    return c.json(seeded, 201);
  });

  app.onError((error, c) => {
    if (error instanceof EideticError) {
      if (error.retryAfterSeconds !== undefined) c.header("Retry-After", String(error.retryAfterSeconds));
      return c.json(
        { error: { code: error.code, message: error.message, matchRan: error.matchRan, requestId: c.get("requestId") } },
        errorStatus(error.httpStatus),
      );
    }
    if (error instanceof z.ZodError) {
      return c.json(
        { error: { code: "VALIDATION", message: error.issues.map((issue) => issue.message).join("; "), matchRan: false, requestId: c.get("requestId") } },
        422,
      );
    }
    console.error(JSON.stringify({ level: "error", code: "INTERNAL", name: error.name, requestId: c.get("requestId") }));
    return c.json({ error: { code: "INTERNAL", message: "The request failed closed.", matchRan: false, requestId: c.get("requestId") } }, 500);
  });

  return app;
}

function geoRoutingOff() {
  return { geoRouting: false, processOptIn: false, active: false, identityMatch: false as const };
}

/** Role gate. `refusal` is a whole sentence, so the desks can translate it. */
function allow(actor: Actor, roles: Role[], refusal: string): void {
  if (!roles.includes(actor.role)) {
    throw new EideticError("FORBIDDEN", refusal, 403, false);
  }
}

function errorStatus(status: number): 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 501 | 502 | 503 {
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 422 || status === 429 || status === 501 || status === 502 || status === 503) {
    return status;
  }
  return 500;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new EideticError("VALIDATION", "Request body must be JSON.", 422, false);
  }
  // A lone surrogate ("\ud83d" with no pair) parses, but it is not text: written into an audit attestation it makes
  // Postgres refuse the jsonb insert and the request fail with a 500. Refuse it here, as malformed JSON.
  if (!isWellFormedJson(body)) throw new EideticError("VALIDATION", "Request body must be JSON.", 422, false);
  return body;
}

/** False when the decoded path, or a decoded query name or value, holds text that cannot be stored. */
function isStorableUrl(raw: string): boolean {
  const url = new URL(raw);
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding: the router keeps such a segment as it was sent, so check it as sent.
  }
  if (!isStorableText(path)) return false;
  for (const [name, value] of url.searchParams) {
    if (!isStorableText(name) || !isStorableText(value)) return false;
  }
  return true;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new EideticError(
      "VALIDATION",
      result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "),
      422,
      false,
    );
  }
  return result.data;
}

function probeBytes(fixtureId: string | undefined, imageBase64: string | undefined, demoMode: boolean): Uint8Array {
  if (Boolean(fixtureId) === Boolean(imageBase64)) {
    throw new EideticError("VALIDATION", "Provide exactly one of fixtureId or imageBase64.", 422, false);
  }
  if (fixtureId) {
    if (!demoMode) {
      throw new EideticError("DEMO_FIXTURES_DISABLED", "Synthetic fixture ids are only accepted while DEMO_MODE is on.", 403, false);
    }
    return syntheticFixture(fixtureId);
  }
  // Node's base64 decoder skips any character it does not know, so a data URL sent whole, URL-safe base64 or a cut-off
  // upload would decode to damaged bytes that could be sealed as a person's template. Only line breaks and spaces
  // (base64 wrapped at 76 columns) are dropped; anything else that is not standard base64 is refused.
  const text = (imageBase64 ?? "").replace(/[\r\n\t ]+/g, "");
  if (!BASE64.test(text)) {
    throw new EideticError("VALIDATION", "imageBase64 must be standard base64 image bytes, without a data: prefix.", 422, false);
  }
  const bytes = Buffer.from(text, "base64");
  if (bytes.length === 0 || bytes.length > 512 * 1024) {
    throw new EideticError("CAPTURE_REJECTED", "Image must be between 1 byte and 512KB.", 422, false);
  }
  return bytes;
}
