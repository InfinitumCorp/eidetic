// © Infinitum Corporation®. All rights reserved.

/**
 * HRVST usage collection for the ei·det·ic desks.
 *
 * The collector is Infinitum HRVST's own `src/collector/hrvst-usage.js`, copied unchanged into each desk's
 * `public/` (and `packages/analytics/vendor/` as the reference copy) and loaded from the desk's own origin.
 * It sends to HRVST's `/v1/usage` with the desk operator's Cumulus ID token.
 *
 * What goes to HRVST is the desk operator's own use of the desk: a fixed event name per desk action, and at most
 * the desk's name as a property. Never a subject, a Cumulus ID, a review or case id, a purpose code, a face, an
 * image, a template, a match score, or a URL. Event names come only from the route table below; a route not in
 * the table sends nothing. Data subjects' consent-first records and biometric templates never enter this path.
 *
 * VITE_HRVST_USAGE_URL is HRVST's usage endpoint (for example https://<hrvst host>/v1/usage). When it is not set
 * the desk collects nothing and loads no other origin, so a build without it behaves exactly as before.
 */
import { SENSITIVE_KEY } from "./redact";

export const HRVST_APP_ID = "eidetic";

export type EideticHrvstDesk = "review-desk" | "purpose-desk";

interface HrvstTracker {
  track(name: string, props?: Record<string, unknown>): void;
  enable(): Promise<boolean>;
  isEnabled(): boolean;
  /** Drop events not yet sent. Present in HRVST's collector since its erase/sign-out handling. */
  clear?(): void;
}

interface HrvstUsageGlobal {
  init(options: { app: string; endpoint: string; token: () => string | null }): HrvstTracker;
}

/** Desk action → HRVST event name. Ids in the path are matched, never sent. */
const ROUTES: ReadonlyArray<readonly [method: string, pattern: RegExp, event: string]> = [
  ["GET", /^\/v1\/me$/, "desk.signed_in"],
  ["GET", /^\/v1\/reviews$/, "review.queue_open"],
  ["GET", /^\/v1\/reviews\/[^/]+$/, "review.case_open"],
  ["POST", /^\/v1\/reviews\/[^/]+\/decide$/, "review.decide"],
  ["POST", /^\/v1\/demo\/seed$/, "review.demo_seed"],
  ["POST", /^\/v1\/purposes$/, "purpose.save"],
  ["POST", /^\/v1\/subjects$/, "consent.record"],
  ["POST", /^\/v1\/subjects\/[^/]+\/withdraw$/, "consent.withdraw_all"],
  ["POST", /^\/v1\/subjects\/[^/]+\/consents\/[^/]+\/withdraw$/, "consent.withdraw"],
  ["POST", /^\/v1\/subjects\/[^/]+\/consents\/[^/]+\/renew$/, "consent.renew"],
  ["GET", /^\/v1\/subjects\/[^/]+\/access-report$/, "subject.access_report"],
  ["GET", /^\/v1\/audit$/, "audit.view"],
  ["GET", /^\/v1\/audit\/export$/, "audit.export"],
  ["GET", /^\/v1\/audit\/verify$/, "audit.verify"],
  ["GET", /^\/v1\/settings\/geo-routing$/, "settings.geo_routing_view"],
  ["POST", /^\/v1\/settings\/geo-routing$/, "settings.geo_routing_save"],
  ["PUT", /^\/v1\/settings\/geo-routing$/, "settings.geo_routing_save"],
  ["GET", /^\/v1\/stats\/usage$/, "usage.view"],
  // The admin desk's overview load (seam status list). The seam names and states stay on the desk.
  ["GET", /^\/v1\/seams$/, "seams.view"],
  // The operator's search is reported as the act of searching only: never the probe image, purpose, dataset,
  // subject, candidates or scores (the path holds none of them, and props are not taken from the call).
  // Named outside HRVST's reserved catalog namespaces (app., screen., search., feature., exp., error., perf.,
  // campaign.): HRVST drops an uncatalogued name there, and its search.submit schema wants a result count we never send.
  ["POST", /^\/v1\/searches$/, "identify.search"],
  ["GET", /^\/v1\/searches\/allowance$/, "identify.allowance_view"],
  ["GET", /^\/v1\/subjects$/, "subject.list_view"],
  ["GET", /^\/v1\/purposes$/, "purpose.list_view"],
  ["POST", /^\/v1\/consents\/sweep$/, "consent.sweep"],
  ["POST", /^\/v1\/bias\/evaluations$/, "bias.evaluate"],
];

/** Every event name the route table can send, for checks against HRVST's catalog. */
export function eideticUsageEventNames(): string[] {
  return [...new Set(ROUTES.map(([, , event]) => event))];
}

/** HRVST's reserved namespaces (src/harvest-catalog.ts RESERVED): only catalogued events may use them. */
export const HRVST_RESERVED_NAMESPACES = ["app.", "screen.", "search.", "feature.", "exp.", "error.", "perf.", "campaign."] as const;

/** The HRVST event for one successful desk API call, or null when the call is not one we report. */
export function eideticUsageEvent(method: string | undefined, path: string): string | null {
  const verb = (method || "GET").toUpperCase();
  // Only the path counts: the query string can carry filters and ids.
  const bare = path.split(/[?#]/, 1)[0] ?? "";
  for (const [m, pattern, event] of ROUTES) if (m === verb && pattern.test(bare)) return event;
  return null;
}

/** Properties allowed past Eidetic's own filter, before HRVST's collector filters them again. */
export function eideticUsageProps(props: Record<string, unknown> | undefined): Record<string, string | number | boolean> | undefined {
  if (!props) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(props)) {
    if (SENSITIVE_KEY.test(key) || /cid|purpose|case|path|url|code|score|note/i.test(key)) continue;
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
    // Strings only as short lower-case labels, so free text and ids cannot ride along.
    else if (typeof value === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(value) && !/\d{3}/.test(value)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The configured endpoint, or null when HRVST is not set for this build. https only, except a local test host. */
export function hrvstEndpoint(raw: string | undefined): string | null {
  const value = (raw || "").trim().replace(/\/+$/, "");
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return value;
}

let tracker: HrvstTracker | null = null;
let deskName: EideticHrvstDesk | null = null;

/**
 * Start HRVST collection for a desk. `token` returns the operator's Cumulus ID token. Does nothing when
 * VITE_HRVST_USAGE_URL is unset or /hrvst-usage.js did not load. Safe to call more than once.
 */
export function initEideticHrvst(desk: EideticHrvstDesk, token: () => string | null, endpointOverride?: string): boolean {
  if (tracker) return true;
  if (typeof window === "undefined") return false;
  const env = (import.meta as { env?: { VITE_HRVST_USAGE_URL?: string } }).env;
  const endpoint = hrvstEndpoint(endpointOverride ?? env?.VITE_HRVST_USAGE_URL);
  const usage = (window as unknown as { HRVSTUsage?: HrvstUsageGlobal }).HRVSTUsage;
  if (!endpoint || !usage || typeof usage.init !== "function") return false;
  tracker = usage.init({ app: HRVST_APP_ID, endpoint, token });
  deskName = desk;
  // As HRVST's own app does: one app.open per desk load, with the platform. Held until a Cumulus ID token is present.
  trackEidetic("app.open", { platform: "web" });
  // A desk computer is shared between operators. When the sign-in goes away (the account bar's own sign-out button
  // sends "cumulus-id"), events still waiting are dropped, so they are never sent under the next operator's token.
  window.addEventListener("cumulus-id", () => {
    if (!token()) clearEideticHrvst();
  });
  return true;
}

/** Drop desk actions not yet sent to HRVST. Called on sign-out. Collection carries on with the next action. */
export function clearEideticHrvst(): void {
  tracker?.clear?.();
}

/** Report one desk action by name. Unknown or malformed names are ignored by the collector. */
export function trackEidetic(event: string, props?: Record<string, unknown>): void {
  if (!tracker) return;
  const clean = eideticUsageProps({ ...props, desk: deskName === "review-desk" ? "review" : "purpose" });
  tracker.track(event, clean);
}

/** Billing actions on the Infinitum revenue API (another origin, so outside the desk route table). Names only. */
export type EideticBillingAction = "billing.plan_view" | "billing.checkout_start" | "billing.portal_open";

/** Report a successful billing action by name: never the plan id, price, Stripe URL or entitlement. */
export function trackEideticBilling(action: EideticBillingAction): void {
  trackEidetic(action);
}

/** Report a successful desk API call, if it is one in the route table. */
export function trackEideticApiCall(method: string | undefined, path: string, ok: boolean): void {
  if (!ok || !tracker) return;
  const event = eideticUsageEvent(method, path);
  if (event) trackEidetic(event);
}

/** Test hook: forget the tracker. */
export function resetEideticHrvstForTests(): void {
  tracker = null;
  deskName = null;
}
