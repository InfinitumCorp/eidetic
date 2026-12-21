// © Infinitum Corporation®. All rights reserved.
//
// Subscriptions and tiers, paid through Stripe via the Infinitum revenue API. The app never holds a
// Stripe key: it sends the signed-in user's Cumulus ID token to the revenue API, which returns a
// Stripe Checkout or customer-portal URL to open. Not shown on MIL deployments.

import { useEffect, useState } from "react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle } from "@eidetic/ui";
import { cidToken } from "./cid";
import { errorMessage, reach } from "./net";

const REVENUE_URL = String(import.meta.env.VITE_REVENUE_URL || "https://infinitum-revenue.infinitumcorp.workers.dev").replace(/\/+$/, "");
const PRODUCT = "eidetic";

export interface Plan {
  id: string;
  product: string;
  name: string;
  channel: "self_serve" | "sales_assisted" | "contract";
  priceCents: number;
  interval: "month" | "year";
  perSeat: boolean;
  included: Record<string, number>;
  features: string[];
  trialDays?: number;
}

interface Entitlement {
  product: string;
  plan: string;
  status: string;
}

async function revenue<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await reach(`${REVENUE_URL}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cidToken() ?? ""}`, ...(init?.body ? { "content-type": "application/json" } : {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body?.error?.message;
    throw new Error(typeof message === "string" && message ? message : `Billing request failed (${response.status})`);
  }
  // A success without a JSON object (a proxy page, an empty reply) is a faulty billing reply, not data.
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error(`Billing request failed (${BAD_GATEWAY})`);
  return body as T;
}

export const formatPrice = (p: Pick<Plan, "priceCents" | "interval" | "perSeat">) =>
  p.priceCents === 0
    ? "Free"
    : `$${(p.priceCents / 100).toLocaleString("en-US", { minimumFractionDigits: p.priceCents % 100 ? 2 : 0 })} / ${p.interval}${p.perSeat ? " per seat" : ""}`;

const BAD_GATEWAY = 502;

export function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const returnUrl = () =>`${window.location.origin}${window.location.pathname}`;

export function Billing({ signedIn }: { signedIn: boolean }) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [current, setCurrent] = useState<Entitlement | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice] = useState<string | null>(() => {
    const q = new URLSearchParams(window.location.search);
    return q.get("billing") === "success" ? "Payment complete. Your plan is active." : q.get("billing") === "cancelled" ? "Checkout cancelled. No charge was made." : null;
  });

  useEffect(() => {
    fetch(`${REVENUE_URL}/v1/catalog`)
      .then((r) => {
        if (!r.ok) throw new Error("catalog");
        return r.json();
      })
      .then((c: { plans?: unknown }) => {
        if (!Array.isArray(c?.plans)) throw new Error("catalog");
        // Only well-formed plans are shown: a malformed entry would break the price line.
        const plans = (c.plans as Plan[]).filter(
          (p) =>
            p !== null &&
            typeof p === "object" &&
            typeof p.id === "string" &&
            typeof p.name === "string" &&
            Number.isFinite(p.priceCents) &&
            typeof p.interval === "string" &&
            p.product === PRODUCT &&
            p.channel !== "contract",
        );
        setPlans(plans);
      })
      .catch(() => setError("Plans could not be loaded."));
  }, []);

  useEffect(() => {
    if (!signedIn) return setCurrent(null);
    revenue<{ products: Entitlement[] }>("/v1/me/entitlements")
      .then((e) => {
        // No products list is a faulty reply: showing "no plan" for it could lead someone to buy twice.
        if (!Array.isArray(e.products)) throw new Error(`Billing request failed (${BAD_GATEWAY})`);
        const entry = e.products.find((p) => p !== null && typeof p === "object" && p.product === PRODUCT) ?? null;
        // plan and status are shown as text; anything else would crash the card.
        if (entry && (typeof entry.plan !== "string" || typeof entry.status !== "string")) throw new Error(`Billing request failed (${BAD_GATEWAY})`);
        setCurrent(entry);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  }, [signedIn]);

  async function go(key: string, path: string, payload: Record<string, unknown>) {
    setBusy(key);
    setError(null);
    try {
      const { url } = await revenue<{ url: string }>(path, { method: "POST", body: JSON.stringify({ ...payload, returnUrl: returnUrl() }) });
      // Only an https checkout page is followed: a javascript: or http: address from a faulty billing reply is refused.
      if (!isHttpsUrl(url)) throw new Error(`Billing request failed (${BAD_GATEWAY})`);
      window.location.assign(url);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Plan and billing</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {notice && <p>{notice}</p>}
        {current && (
          <p>
            Current plan: <span className="text-foreground">{plans.find((p) => p.id === current.plan)?.name ?? current.plan}</span>{" "}
            <Badge variant="outline">{current.status}</Badge>
          </p>
        )}
        <ul className="space-y-3">
          {plans.map((plan) => (
            <li key={plan.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-foreground">{plan.name}</span>
                <span className="text-muted-foreground">{formatPrice(plan)}</span>
                {plan.channel === "sales_assisted" && <Badge variant="outline">Approved organisations</Badge>}
              </div>
              <Button
                size="sm"
                disabled={!signedIn || busy !== null || current?.plan === plan.id}
                onClick={() => go(plan.id, "/v1/subscriptions/checkout", { planId: plan.id })}
              >
                {current?.plan === plan.id ? "Current plan" : busy === plan.id ? "Opening checkout…" : "Subscribe"}
              </Button>
            </li>
          ))}
        </ul>
        <Button variant="outline" size="sm" disabled={!signedIn || busy !== null} onClick={() => go("portal", "/v1/billing/portal", {})}>
          Manage billing
        </Button>
        {!signedIn && <p className="text-muted-foreground">Sign in with Cumulus ID to subscribe.</p>}
        <p className="text-muted-foreground">
          Plans for approved organisations open checkout after Infinitum clears your organisation's purpose review.
        </p>
        {error && <p className="text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
