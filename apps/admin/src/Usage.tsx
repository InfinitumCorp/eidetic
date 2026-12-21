// © Infinitum Corporation®. All rights reserved.
//
// How the desk was used recently, read from the audit log by the API: searches that ran or were refused,
// why they were refused, and what reviewers decided. Counts only; no subject identifiers.

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@eidetic/ui";
import { errorMessage } from "./net";

interface UsageStats {
  since: string;
  hours: number;
  searches: { total: number; ran: number; refused: number };
  byPurpose: Array<{ purposeCode: string; ran: number; refused: number }>;
  refusalsByCode: Array<{ code: string; count: number }>;
  decisions: { confirm: number; reject: number; inconclusive: number; refused: number };
  pendingReviews: number;
}

type Call = <T>(path: string, init?: RequestInit) => Promise<T>;

const count = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** True when the reply has every figure the card shows, so a faulty or mismatched reply cannot crash the desk. */
function isUsageStats(value: unknown): value is UsageStats {
  if (!record(value) || !count(value.hours)) return false;
  const { searches, decisions, byPurpose, refusalsByCode } = value;
  return (
    record(searches) &&
    count(searches.total) &&
    count(searches.ran) &&
    count(searches.refused) &&
    record(decisions) &&
    count(decisions.confirm) &&
    count(decisions.reject) &&
    count(decisions.inconclusive) &&
    count(decisions.refused) &&
    count(value.pendingReviews) &&
    Array.isArray(byPurpose) &&
    byPurpose.every((row) => record(row) && typeof row.purposeCode === "string" && count(row.ran) && count(row.refused)) &&
    Array.isArray(refusalsByCode) &&
    refusalsByCode.every((row) => record(row) && typeof row.code === "string" && count(row.count))
  );
}

const WINDOWS = [
  { hours: 24, label: "Last 24 hours" },
  { hours: 24 * 7, label: "Last 7 days" },
  { hours: 24 * 30, label: "Last 30 days" },
];

export function Usage({ api, refresh }: { api: Call; refresh: unknown }) {
  const [hours, setHours] = useState(24);
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A slower answer for a window the admin already left must not show under the new window's label.
    let live = true;
    api<unknown>(`/v1/stats/usage?hours=${hours}`)
      .then((body) => {
        if (!live) return;
        // Same message the desk shows for any other faulty reply.
        if (!isUsageStats(body)) throw new Error("Request failed (502)");
        setStats(body);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!live) return;
        // Figures for another window must not stay under this window's label.
        setStats((previous) => (previous && previous.hours === hours ? previous : null));
        setError(errorMessage(reason));
      });
    return () => {
      live = false;
    };
  }, [api, hours, refresh]);

  const figure = (value: number, label: string) => (
    <div className="rounded-md border border-border p-3">
      <p className="text-2xl font-semibold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Usage</CardTitle>
          <select
            aria-label="Usage window"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            value={hours}
            onChange={(event) => setHours(Number(event.target.value))}
          >
            {WINDOWS.map((window) => (
              <option key={window.hours} value={window.hours}>
                {window.label}
              </option>
            ))}
          </select>
        </div>
      </CardHeader>
      <CardContent className="space-y-4" data-testid="usage">
        {error && <p className="text-sm text-destructive">{error}</p>}
        {stats && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {figure(stats.searches.ran, "Searches run")}
              {figure(stats.searches.refused, "Searches refused")}
              {figure(stats.decisions.confirm + stats.decisions.reject + stats.decisions.inconclusive, "Review decisions")}
              {figure(stats.pendingReviews, "Waiting for a reviewer")}
            </div>
            <p className="text-xs text-muted-foreground">
              {`Confirmed ${stats.decisions.confirm} · rejected ${stats.decisions.reject} · inconclusive ${stats.decisions.inconclusive} · refused at review ${stats.decisions.refused}`}
            </p>
            {stats.byPurpose.length > 0 && (
              <div>
                <p className="mb-1 text-sm font-medium">By purpose</p>
                <ul className="space-y-1 text-sm">
                  {stats.byPurpose.map((row) => (
                    <li key={row.purposeCode} className="flex justify-between gap-3">
                      <span className="font-mono text-xs">{row.purposeCode}</span>
                      <span className="text-muted-foreground">{`${row.ran} run · ${row.refused} refused`}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {stats.refusalsByCode.length > 0 && (
              <div>
                <p className="mb-1 text-sm font-medium">Why searches were refused</p>
                <ul className="space-y-1 text-sm">
                  {stats.refusalsByCode.map((row) => (
                    <li key={row.code} className="flex justify-between gap-3">
                      <span className="font-mono text-xs">{row.code}</span>
                      <span className="tabular-nums text-muted-foreground">{row.count}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {stats.searches.total === 0 && <p className="text-sm text-muted-foreground">No searches in this window.</p>}
          </>
        )}
      </CardContent>
    </Card>
  );
}
