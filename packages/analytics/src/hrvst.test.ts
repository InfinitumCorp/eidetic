// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  HRVST_APP_ID,
  HRVST_RESERVED_NAMESPACES,
  clearEideticHrvst,
  eideticUsageEvent,
  eideticUsageEventNames,
  eideticUsageProps,
  hrvstEndpoint,
  initEideticHrvst,
  resetEideticHrvstForTests,
  trackEidetic,
  trackEideticApiCall,
  trackEideticBilling,
} from "./hrvst";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const COLLECTOR = read("packages/analytics/vendor/hrvst-usage.js");

/** Load HRVST's collector into a fake page, the way /hrvst-usage.js loads in a desk. */
function loadCollector(initialToken: string | null) {
  let token = initialToken;
  const listeners: Record<string, Array<() => void>> = {};
  const calls: Array<{ url: string; body: { app?: string; events?: Array<{ name: string; props?: Record<string, unknown> }> } }> = [];
  const timers: Array<() => void> = [];
  const fetch = async (url: string, init: { body?: string }) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : {} });
    return { ok: true, json: async () => ({}) };
  };
  const window: Record<string, unknown> = {
    addEventListener: (type: string, fn: () => void) => (listeners[type] ??= []).push(fn),
  };
  const document = { addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(COLLECTOR, {
    window,
    document,
    fetch,
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout: () => {},
  });
  (globalThis as { window?: unknown }).window = window;
  return {
    calls,
    token: () => token,
    /** The account bar changing the sign-in: a new token, or null for signed out. */
    signIn: (next: string | null) => {
      token = next;
      for (const fn of listeners["cumulus-id"] ?? []) fn();
    },
    flush: async () => {
      await new Promise((r) => setImmediate(r));
      for (const fn of timers.splice(0)) fn();
      await new Promise((r) => setImmediate(r));
    },
  };
}

afterEach(() => {
  resetEideticHrvstForTests();
  delete (globalThis as { window?: unknown }).window;
});

describe("HRVST usage collector copy", () => {
  it("is the same file in both desks and the vendor copy", () => {
    expect(read("apps/reviewer/public/hrvst-usage.js")).toBe(COLLECTOR);
    expect(read("apps/admin/public/hrvst-usage.js")).toBe(COLLECTOR);
    expect(COLLECTOR).toContain("window.HRVSTUsage = { init }");
  });

  it("is loaded by both desks from their own origin, before the app", () => {
    for (const desk of ["reviewer", "admin"]) {
      const html = read(`apps/${desk}/index.html`);
      const collector = html.indexOf('<script src="/hrvst-usage.js" defer></script>');
      expect(collector).toBeGreaterThan(-1);
      expect(collector).toBeLessThan(html.indexOf('src="/src/main.tsx"'));
    }
  });

  it("leaves the CSP to the image build, with no HRVST host baked in", () => {
    for (const desk of ["reviewer", "admin"]) {
      const conf = read(`apps/${desk}/nginx.conf`);
      expect(conf).toMatch(/connect-src 'self' https:\/\/api2\.amplitude\.com https:\/\/api\.amplitude\.com __HRVST_ORIGIN__/);
      const docker = read(`apps/${desk}/Dockerfile`);
      expect(docker).toMatch(/^ARG VITE_HRVST_USAGE_URL=\r?$/m);
      expect(docker).toContain("__HRVST_ORIGIN__");
    }
  });
});

describe("desk action → HRVST event", () => {
  it("maps known desk calls by route, never by id", () => {
    expect(eideticUsageEvent("POST", "/v1/reviews/rev_123/decide")).toBe("review.decide");
    expect(eideticUsageEvent("GET", "/v1/reviews/rev_123")).toBe("review.case_open");
    expect(eideticUsageEvent(undefined, "/v1/reviews?status=pending")).toBe("review.queue_open");
    expect(eideticUsageEvent("POST", "/v1/subjects/cid%3Aada/consents/retail/withdraw")).toBe("consent.withdraw");
    expect(eideticUsageEvent("GET", "/v1/audit?limit=20&action=consent.recorded")).toBe("audit.view");
  });

  it("reports the operator's search, sweep and bias runs by name only", () => {
    expect(eideticUsageEvent("POST", "/v1/searches")).toBe("identify.search");
    expect(eideticUsageEvent("GET", "/v1/searches/allowance")).toBe("identify.allowance_view");
    expect(eideticUsageEvent("GET", "/v1/subjects")).toBe("subject.list_view");
    expect(eideticUsageEvent("GET", "/v1/purposes")).toBe("purpose.list_view");
    expect(eideticUsageEvent("POST", "/v1/consents/sweep")).toBe("consent.sweep");
    expect(eideticUsageEvent("POST", "/v1/bias/evaluations")).toBe("bias.evaluate");
    expect(eideticUsageEvent("GET", "/v1/settings/geo-routing")).toBe("settings.geo_routing_view");
    expect(eideticUsageEvent("GET", "/v1/seams")).toBe("seams.view");
    expect(eideticUsageEvent("GET", "/v1/edition")).toBeNull();
    // A bias report is read by release id; that is not in the table.
    expect(eideticUsageEvent("GET", "/v1/bias/evaluations/rel-1")).toBeNull();
  });

  it("keeps every desk event out of HRVST's reserved catalog namespaces, so HRVST does not drop it", () => {
    const names = [...eideticUsageEventNames(), "billing.plan_view", "billing.checkout_start", "billing.portal_open"];
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) {
      expect(HRVST_RESERVED_NAMESPACES.some((ns) => name.startsWith(ns)), name).toBe(false);
      // HRVST's generic path keeps names of this shape only.
      expect(name).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
    }
  });

  it("sends nothing for calls not in the table", () => {
    expect(eideticUsageEvent("GET", "/v1/health")).toBeNull();
    expect(eideticUsageEvent("POST", "/v1/match")).toBeNull();
    expect(eideticUsageEvent("POST", "/v1/enroll")).toBeNull();
    expect(eideticUsageEvent("DELETE", "/v1/reviews/rev_1/decide")).toBeNull();
  });

  it("every event name is one HRVST accepts", () => {
    for (const [method, path] of [
      ["GET", "/v1/me"],
      ["POST", "/v1/demo/seed"],
      ["POST", "/v1/purposes"],
      ["POST", "/v1/subjects"],
      ["POST", "/v1/subjects/x/withdraw"],
      ["POST", "/v1/subjects/x/consents/y/renew"],
      ["GET", "/v1/subjects/x/access-report"],
      ["GET", "/v1/audit/export"],
      ["GET", "/v1/audit/verify"],
      ["POST", "/v1/settings/geo-routing"],
      ["GET", "/v1/stats/usage?hours=24"],
    ] as const) {
      const event = eideticUsageEvent(method, path);
      expect(event, path).toMatch(/^[a-z][a-z0-9_.:-]{0,63}$/);
    }
  });
});

describe("property filter", () => {
  it("keeps short labels, numbers and booleans only", () => {
    expect(eideticUsageProps({ desk: "review", count: 3, ok: true })).toEqual({ desk: "review", count: 3, ok: true });
  });

  it("drops subject, face, match, id, purpose and free-text values", () => {
    expect(
      eideticUsageProps({
        subject: "cid:ada",
        face_id: "f1",
        match_score: 0.92,
        review_id: "rev_1",
        purpose: "retail",
        cid: "cid:ada",
        template: "x",
        note: "short",
        label: "Ada Lovelace",
        ref: "rev_123456",
      }),
    ).toBeUndefined();
  });
});

describe("endpoint", () => {
  it("is off when unset or not https", () => {
    expect(hrvstEndpoint(undefined)).toBeNull();
    expect(hrvstEndpoint("")).toBeNull();
    expect(hrvstEndpoint("http://hrvst.example/v1/usage")).toBeNull();
    expect(hrvstEndpoint("not a url")).toBeNull();
    expect(hrvstEndpoint("https://u:p@hrvst.example/v1/usage")).toBeNull();
  });

  it("accepts https and a local test host", () => {
    expect(hrvstEndpoint("https://hrvst.example/v1/usage/")).toBe("https://hrvst.example/v1/usage");
    expect(hrvstEndpoint("http://127.0.0.1:8787/v1/usage")).toBe("http://127.0.0.1:8787/v1/usage");
  });
});

describe("collection through HRVST's collector", () => {
  it("does nothing without an endpoint", async () => {
    const page = loadCollector("cid-token");
    expect(initEideticHrvst("review-desk", page.token, "")).toBe(false);
    trackEideticApiCall("POST", "/v1/reviews/rev_1/decide", true);
    await page.flush();
    expect(page.calls).toHaveLength(0);
  });

  it("does nothing when the collector did not load", () => {
    (globalThis as { window?: unknown }).window = {};
    expect(initEideticHrvst("review-desk", () => "t", "https://hrvst.example/v1/usage")).toBe(false);
  });

  it("sends the operator's desk actions as app eidetic, with no ids", async () => {
    const page = loadCollector("cid-token");
    expect(initEideticHrvst("review-desk", page.token, "https://hrvst.example/v1/usage")).toBe(true);
    trackEideticApiCall("POST", "/v1/reviews/rev_secret_42/decide", true);
    trackEideticApiCall("POST", "/v1/reviews/rev_secret_43/decide", false); // a refused call is not an action
    trackEideticApiCall("POST", "/v1/match", true); // not in the table
    trackEidetic("review.decide", { subject: "cid:ada", match_score: 0.99 });
    await page.flush();

    expect(page.calls.some((c) => c.url === "https://hrvst.example/v1/usage/consents")).toBe(true);
    const batch = page.calls.find((c) => c.url === "https://hrvst.example/v1/usage/events");
    expect(batch?.body.app).toBe(HRVST_APP_ID);
    expect(batch?.body.events?.map((e) => e.name)).toEqual(["app.open", "review.decide", "review.decide"]);
    const [open, ...actions] = batch?.body.events ?? [];
    expect(open?.props).toEqual({ platform: "web", desk: "review" });
    for (const event of actions) expect(event.props).toEqual({ desk: "review" });
    const sent = JSON.stringify(page.calls);
    expect(sent).not.toContain("rev_secret");
    expect(sent).not.toContain("cid:ada");
    expect(sent).not.toContain("0.99");
  });

  it("waits for a Cumulus ID sign-in before sending", async () => {
    const page = loadCollector(null);
    initEideticHrvst("purpose-desk", page.token, "https://hrvst.example/v1/usage");
    trackEideticApiCall("POST", "/v1/purposes", true);
    await page.flush();
    expect(page.calls).toHaveLength(0);
  });

  it("drops actions not yet sent when the operator signs out, so the next operator never sends them", async () => {
    const page = loadCollector("operator-a");
    initEideticHrvst("review-desk", page.token, "https://hrvst.example/v1/usage");
    trackEideticApiCall("POST", "/v1/reviews/rev_1/decide", true);
    page.signIn(null); // operator A signs out before the batch timer fires
    page.signIn("operator-b");
    trackEideticApiCall("GET", "/v1/reviews", true);
    await page.flush();
    const names = page.calls.filter((c) => c.url.endsWith("/events")).flatMap((c) => c.body.events?.map((e) => e.name) ?? []);
    expect(names).toEqual(["review.queue_open"]);
  });

  it("reports billing actions by name only, never the plan or the Stripe URL", async () => {
    const page = loadCollector("cid-token");
    initEideticHrvst("purpose-desk", page.token, "https://hrvst.example/v1/usage");
    trackEideticBilling("billing.plan_view");
    trackEideticBilling("billing.checkout_start");
    trackEideticBilling("billing.portal_open");
    await page.flush();
    const events = page.calls.filter((c) => c.url.endsWith("/events")).flatMap((c) => c.body.events ?? []);
    expect(events.map((e) => e.name)).toEqual(["app.open", "billing.plan_view", "billing.checkout_start", "billing.portal_open"]);
    for (const event of events.slice(1)) expect(event.props).toEqual({ desk: "purpose" });
  });

  it("billing sends nothing when HRVST is not set", async () => {
    const page = loadCollector("cid-token");
    initEideticHrvst("purpose-desk", page.token, "");
    trackEideticBilling("billing.checkout_start");
    await page.flush();
    expect(page.calls).toHaveLength(0);
  });

  it("clearEideticHrvst is safe before collection starts", () => {
    expect(() => clearEideticHrvst()).not.toThrow();
  });
});
