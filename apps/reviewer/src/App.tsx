// © Infinitum Corporation®. All rights reserved.
import { FirmSuite } from "./firm/FirmSuite";

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card, CardContent, Label, RavenMark, Textarea } from "@eidetic/ui";
import { CidAccount, CidSignIn } from "./CidSignIn";
import { OperatorSearch } from "./OperatorSearch";
import { useCumulusId } from "./cid";
import { watchHealth } from "./health";
import { errorMessage, reach } from "./net";
import { NOTE_MAX, noteReadable, noteShortfall } from "./note";
import { confirmableCid, watchQueue, withReread } from "./refresh";

// How long a review has waited, in the largest unit that fits. Over a day is flagged on the queue.
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
function waited(createdAt: string, now: number): string {
  const ms = Math.max(0, now - new Date(createdAt).getTime());
  if (ms < MINUTE) return "Waiting under a minute";
  if (ms < 60 * MINUTE) return `Waiting ${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) return `Waiting ${Math.floor(ms / (60 * MINUTE))} h`;
  return `Waiting ${Math.floor(ms / DAY)} d`;
}

interface Me {
  id: string;
  displayName: string;
  role: "admin" | "operator" | "reviewer" | "auditor";
}

interface ReviewSummary {
  reviewId: string;
  status: "pending" | "decided";
  finalDecision: "confirm" | "reject" | "inconclusive" | null;
  purposeCode: string;
  datasetId: string;
  legalBasis: string;
  createdAt: string;
  topConfidence: number | null;
  subjectName: string | null;
  searchedBy: { id: string; displayName: string };
}

interface Candidate {
  cid: string;
  displayName: string;
  confidence: number;
  rank: number;
  evidence: Array<{ kind: string; summary: string; weight: number }>;
  consentStatus?: "granted" | "withdrawn" | "expired";
}

interface ReviewDetail extends ReviewSummary {
  notes: string | null;
  selectedCid: string | null;
  candidates: Candidate[];
  searchId: string;
}

interface ApiError extends Error {
  code?: string;
  matchRan?: boolean;
  status?: number;
}

/** A refusal that clears with time (the API or the sign-in issuer busy or down), not a verdict on who is signed in. */
function isTransient(reason: ApiError): boolean {
  return reason.status === 429 || (reason.status !== undefined && reason.status >= 500);
}

const UNAUTHENTICATED = "eidetic-unauthenticated";

/** The API's refusal message, when the reply carries one as text (a proxy or a faulty reply may not). */
function apiMessage(body: unknown): string | undefined {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" && message ? message : undefined;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const score = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A refusal for a success reply the desk cannot show: transient, like a bad gateway, so the sign-in is kept. */
function faultyReply(): ApiError {
  const error = new Error("Request failed (502)") as ApiError;
  error.status = 502;
  return error;
}

function isMe(value: unknown): value is Me {
  return (
    record(value) &&
    text(value.id) &&
    text(value.displayName) &&
    (value.role === "admin" || value.role === "operator" || value.role === "reviewer" || value.role === "auditor")
  );
}

/** Every field the queue and the review panel show, checked so a faulty or mismatched reply cannot crash the desk. */
function isReviewSummary(value: unknown): value is ReviewSummary {
  return (
    record(value) &&
    text(value.reviewId) &&
    (value.status === "pending" || value.status === "decided") &&
    (value.finalDecision === null || value.finalDecision === "confirm" || value.finalDecision === "reject" || value.finalDecision === "inconclusive") &&
    text(value.purposeCode) &&
    text(value.datasetId) &&
    text(value.legalBasis) &&
    text(value.createdAt) &&
    (value.topConfidence === null || score(value.topConfidence)) &&
    (value.subjectName === null || text(value.subjectName)) &&
    record(value.searchedBy) &&
    text(value.searchedBy.id) &&
    text(value.searchedBy.displayName)
  );
}

function isCandidate(value: unknown): value is Candidate {
  return (
    record(value) &&
    text(value.cid) &&
    text(value.displayName) &&
    score(value.confidence) &&
    score(value.rank) &&
    (value.consentStatus === undefined ||
      value.consentStatus === "granted" ||
      value.consentStatus === "withdrawn" ||
      value.consentStatus === "expired") &&
    Array.isArray(value.evidence) &&
    value.evidence.every((item) => record(item) && text(item.kind) && text(item.summary))
  );
}

function isReviewDetail(value: unknown): value is ReviewDetail {
  if (!isReviewSummary(value)) return false;
  const { notes, candidates } = value as unknown as Record<string, unknown>;
  return (notes === undefined || notes === null || text(notes)) && Array.isArray(candidates) && candidates.every(isCandidate);
}

async function api<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const response = await reach(path, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  // The issuer no longer accepts this sign-in (revoked, or expired before the account bar noticed). Tell the desk, so
  // it shows the sign-in card instead of failing every call with the old token.
  // The token used travels with the event, so a late 401 for an older token cannot sign out a newer session.
  if (response.status === 401) window.dispatchEvent(new CustomEvent(UNAUTHENTICATED, { detail: { message: apiMessage(body), token } }));
  if (!response.ok) {
    const error = new Error(apiMessage(body) ?? `Request failed (${response.status})`) as ApiError;
    error.code = body?.error?.code;
    error.matchRan = body?.error?.matchRan;
    error.status = response.status;
    throw error;
  }
  // The API answers every success with a JSON object. Anything else (JSON null, a list) is a faulty reply, refused
  // like a bad gateway so the desk shows an error instead of failing on a missing field.
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    const error = new Error("Request failed (502)") as Error & { status?: number };
    error.status = 502;
    throw error;
  }
  return body as T;
}

export function App() {
  const { token: cidToken } = useCumulusId();
  const token = cidToken ?? "";
  const [me, setMe] = useState<Me | null>(null);
  const [meError, setMeError] = useState<string | null>(null);
  const meRef = useRef<Me | null>(null);
  meRef.current = me;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const [health, setHealth] = useState<"loading" | "up" | "down">("loading");
  const [demoMode, setDemoMode] = useState(false);
  const [queue, setQueue] = useState<ReviewSummary[]>([]);
  const [filter, setFilter] = useState<"pending" | "decided">("pending");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [notes, setNotes] = useState("");
  const [selectedCid, setSelectedCid] = useState<string | null>(null);
  // A refusal can carry a note; each stays its own text node so the desk can translate the API message.
  const [error, setError] = useState<string | { text: string; note: string } | null>(null);
  const [receipt, setReceipt] = useState<{ message: string; hash: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // Responses can arrive out of order. Only the newest queue request, and only the review still selected, may
  // update the desk, so a slow answer for an earlier filter or review never replaces the one on screen.
  const queueRequest = useRef(0);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const detailRef = useRef(detail);
  detailRef.current = detail;

  // Keep the "waiting" times current without reloading the queue.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () =>
      watchHealth(
        (body) => {
          setDemoMode(Boolean(body.demoMode));
          setHealth("up");
        },
        () => setHealth("down"),
      ),
    [],
  );

  async function fetchQueue(status: "pending" | "decided", bearer: string) {
    const body = await api<{ reviews?: unknown }>(`/v1/reviews?status=${status}`, bearer);
    // Entries the queue cannot show (a faulty or mismatched reply) are left out instead of crashing the desk.
    return Array.isArray(body.reviews) ? body.reviews.filter(isReviewSummary) : [];
  }

  async function loadQueue(nextFilter = filter) {
    const request = ++queueRequest.current;
    const reviews = await fetchQueue(nextFilter, token);
    if (request === queueRequest.current) setQueue(reviews);
    return reviews;
  }

  // New reviews show up on an open desk, and the open review picks up a decision or consent change made elsewhere.
  // A background read never takes the place of one the reviewer asked for: a queue answer is dropped if another load (a tab change, a decision, another person signing in) started meanwhile.
  useEffect(() => {
    if (!me?.id) return;
    return watchQueue(async () => {
      const request = queueRequest.current;
      const status = filterRef.current;
      const reviews = await fetchQueue(status, tokenRef.current);
      if (request === queueRequest.current && status === filterRef.current) setQueue(reviews);

      const open = detailRef.current;
      if (open?.status !== "pending" || open.reviewId !== selectedRef.current) return;
      const personId = meRef.current?.id;
      const fresh = await api<unknown>(`/v1/reviews/${encodeURIComponent(open.reviewId)}`, tokenRef.current);
      // The note being typed and the selection are left alone.
      if (stillFor(personId) && isReviewDetail(fresh)) setDetail((current) => withReread(current, fresh, selectedRef.current));
    });
    // Everything the read needs is taken from refs; only signing in or out restarts the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);

  useEffect(() => {
    setMeError(null);
    if (health !== "up" || !token) {
      setMe(null);
      return;
    }
    // A refreshed token for the same person keeps the desk mounted, so a note being typed is not lost. The actor is
    // replaced only when the API answers for someone else.
    let current = true;
    api<{ actor?: unknown }>("/v1/me", token)
      .then((body) => {
        // A reply without a usable actor is the API's fault, not a refusal of this sign-in: transient, as a 502.
        if (!isMe(body.actor)) throw faultyReply();
        const actor = body.actor;
        if (current) setMe((previous) => (previous && previous.id === actor.id && previous.role === actor.role ? previous : actor));
      })
      .catch((reason: ApiError) => {
        if (!current) return;
        // A transient failure while re-checking a refreshed token keeps the person signed in (and a note being
        // typed); the reason shows as an ordinary error. Only a real refusal, or no session yet, shows the sign-in card.
        if (isTransient(reason) && meRef.current) {
          setError(reason.message);
          return;
        }
        setMe(null);
        setMeError(reason.message);
      });
    return () => {
      current = false;
    };
  }, [health, token]);

  useEffect(() => {
    const onUnauthenticated = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string; token: string }>).detail;
      if (detail.token !== tokenRef.current) return; // answered for a token the desk no longer uses
      setMe(null);
      setMeError(detail.message ?? "Sign in with Cumulus ID.");
    };
    window.addEventListener(UNAUTHENTICATED, onUnauthenticated);
    return () => window.removeEventListener(UNAUTHENTICATED, onUnauthenticated);
  }, []);

  // Whose lists are on screen. When someone else signs in on this desk, the previous person's queue, open review,
  // note and receipt are cleared before anything loads, so a refused or failed load cannot leave them showing.
  const shownFor = useRef<string | null>(null);

  useEffect(() => {
    if (!me) return;
    if (shownFor.current !== null && shownFor.current !== me.id) {
      queueRequest.current++; // a queue page still in flight for the previous person is dropped
      setQueue([]);
      setSelectedId(null);
      setDetail(null);
      setSelectedCid(null);
      setNotes("");
      setReceipt(null);
    }
    shownFor.current = me.id;
    setError(null);
    loadQueue().catch((reason: ApiError) => setError(reason.message));
    // the signed-in actor and filter are the real dependencies
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, filter]);

  useEffect(() => {
    if (!selectedId || !me) return;
    let current = true;
    setError(null);
    api<unknown>(`/v1/reviews/${encodeURIComponent(selectedId)}`, token)
      .then((body) => {
        if (!current) return;
        if (!isReviewDetail(body)) throw faultyReply();
        setDetail(body);
        setSelectedCid(body.candidates.find((candidate) => !candidate.consentStatus || candidate.consentStatus === "granted")?.cid ?? null);
        setNotes("");
        setReceipt(null);
      })
      .catch((reason: ApiError) => {
        if (!current) return;
        // Never leave another review's candidates and notes on screen under this selection.
        setDetail(null);
        setError(reason.message);
      });
    return () => {
      current = false;
    };
    // The actor's id, not the object: re-reading /v1/me must not reload the review and clear the note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, me?.id]);

  /** Whether the person this handler started for is still the one signed in (see the person-switch reset). */
  function stillFor(personId: string | undefined) {
    return meRef.current?.id === personId;
  }

  async function seed() {
    const personId = meRef.current?.id;
    setBusy(true);
    setError(null);
    try {
      const seeded = await api<{ reviewId?: unknown }>("/v1/demo/seed", token, { method: "POST", body: "{}" });
      if (!stillFor(personId)) return;
      setFilter("pending");
      await loadQueue("pending");
      if (!stillFor(personId)) return;
      if (text(seeded.reviewId)) setSelectedId(seeded.reviewId);
    } catch (reason) {
      if (stillFor(personId)) setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function decide(decision: "confirm" | "reject" | "inconclusive") {
    if (!detail) return;
    const chosenCid = confirmableCid(detail.candidates, selectedCid);
    const personId = meRef.current?.id;
    setBusy(true);
    setError(null);
    const reviewId = detail.reviewId;
    try {
      const result = await api<{ audit?: { hash?: unknown }; message?: unknown }>(`/v1/reviews/${encodeURIComponent(reviewId)}/decide`, token, {
        method: "POST",
        body: JSON.stringify({
          decision,
          notes,
          ...(decision === "confirm" && chosenCid ? { selectedCid: chosenCid } : {}),
        }),
      });
      // The decision is saved once the API says so: a reply short of the message or hash must not turn it into a
      // reported failure. The receipt shows whatever the reply carries.
      const hash = record(result.audit) && text(result.audit.hash) ? result.audit.hash : "";
      if (selectedRef.current === reviewId && (text(result.message) || hash)) {
        setReceipt({ message: text(result.message) ? result.message : "", hash });
      }
    } catch (reason) {
      const apiError: Partial<ApiError> = reason instanceof Error ? reason : {};
      if (stillFor(personId)) setError(apiError.matchRan === false ? { text: errorMessage(reason), note: "No new match was run." } : errorMessage(reason));
    }
    // Refresh after a decision and after a refusal alike: another reviewer may have decided it first (409), or a
    // consent change may have landed. A failed refresh does not turn a saved decision into a reported failure.
    try {
      // Someone else signed in while this was saving: their desk was reset and loads its own queue.
      if (!stillFor(personId)) return;
      // The tab on screen now, which may not be the one this decision started from.
      await loadQueue(filterRef.current);
      if (!stillFor(personId)) return;
      const refreshed = await api<unknown>(`/v1/reviews/${encodeURIComponent(reviewId)}`, token);
      if (!isReviewDetail(refreshed)) return; // the next queue refresh picks it up
      // The reviewer may have opened another review while this one was saving. Leave that one on screen.
      if (selectedRef.current === refreshed.reviewId) setDetail(refreshed);
    } catch {
      // The next queue refresh picks it up.
    } finally {
      setBusy(false);
    }
  }

  const call = useCallback(<T,>(path: string, init?: RequestInit) => api<T>(path, token, init), [token]);

  async function queued(reviewId: string) {
    const personId = meRef.current?.id;
    setFilter("pending");
    await loadQueue("pending").catch((reason: ApiError) => {
      if (stillFor(personId)) setError(reason.message);
    });
    if (stillFor(personId)) setSelectedId(reviewId);
  }

  // Until the newly selected review has loaded, the panel still shows the previous one: no decision until they match.
  const canDecide =
    me?.role === "reviewer" && detail?.status === "pending" && detail.reviewId === selectedId && detail.searchedBy.id !== me.id;
  // The API wants a readable note of at least 8 characters, and a selected candidate to confirm. Say so before the click.
  const noteShort = noteShortfall(notes);
  const noteOk = noteShort === 0 && noteReadable(notes);
  const confirmable = detail ? confirmableCid(detail.candidates, selectedCid) : null;

  return (
    <div className="min-h-screen">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="app-bar">
        <a className="app-wordmark" href="/">
          <RavenMark className="raven-mark" />
          ei·det·ic<sup className="tm">™</sup>
        </a>
        <nav className="app-nav" aria-label="Main">
          <a href="/" aria-current="page">Review desk</a>
        </nav>
        <CidAccount />
      </header>

      <main id="main" className="app-main grid gap-4 lg:grid-cols-[320px_1fr]">
        <div className="app-head lg:col-span-2">
          <div>
            <h1>Review desk</h1>
            <p className="max-w-xl">A score is evidence. The decision is yours. Nothing here becomes a match until a reviewer records it.</p>
          </div>
        </div>
        {health === "loading" && <p className="text-muted-foreground lg:col-span-2">Checking the API…</p>}
        {health === "down" && (
          <Card className="lg:col-span-2">
            <CardContent className="pt-5">
              <p>The API is not reachable. Start it with <code className="font-mono">pnpm dev</code> or Docker Compose, then reload.</p>
            </CardContent>
          </Card>
        )}
        {health === "up" && !me && (
          <div className="lg:col-span-2">
            <CidSignIn desk="review" error={meError} signedIn={Boolean(token)} />
          </div>
        )}
        {health === "up" && me && (
          <>
            <section className="space-y-3">
              {me.role === "operator" && <OperatorSearch key={me.id} call={call} role={me.role} demoMode={demoMode} onQueued={queued} />}
              <div className="flex gap-2">
                <Button variant={filter === "pending" ? "default" : "outline"} size="sm" onClick={() => setFilter("pending")}>
                  Waiting
                </Button>
                <Button variant={filter === "decided" ? "default" : "outline"} size="sm" onClick={() => setFilter("decided")}>
                  Decided
                </Button>
              </div>
              {queue.length === 0 && (
                <Card>
                  <CardContent className="space-y-3 pt-5 text-sm">
                    <p>Nothing is in this queue. Searches appear here only after purpose and consent both pass.</p>
                    {demoMode && me?.role === "admin" && filter === "pending" && (
                      <Button onClick={seed} disabled={busy}>
                        Load synthetic demo
                      </Button>
                    )}
                  </CardContent>
                </Card>
              )}
              {(filter === "pending" ? [...queue].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : queue).map((item) => (
                <button
                  key={item.reviewId}
                  className={`w-full rounded-lg border px-3 py-3 text-left ${selectedId === item.reviewId ? "border-primary bg-card" : "border-border bg-card/60"}`}
                  onClick={() => setSelectedId(item.reviewId)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{item.subjectName ?? "No leading candidate"}</span>
                    <Badge variant={item.finalDecision ? "secondary" : "outline"}>{item.finalDecision ?? "Unconfirmed"}</Badge>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {item.purposeCode} · {item.topConfidence === null ? "no score" : item.topConfidence.toFixed(2)}
                  </p>
                  {!item.finalDecision && (
                    <p
                      data-testid="review-age"
                      className={`mt-1 text-xs ${now - new Date(item.createdAt).getTime() >= DAY ? "text-destructive" : "text-muted-foreground"}`}
                    >
                      {waited(item.createdAt, now)}
                    </p>
                  )}
                </button>
              ))}
            </section>

            <section>
              {!detail && (
                <Card>
                  <CardContent className="pt-5 text-sm text-muted-foreground">
                    Select a review. Confidence stays labeled unconfirmed until you record a decision.
                  </CardContent>
                </Card>
              )}
              {detail && (
                <Card>
                  <CardContent className="space-y-4 pt-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="text-xs uppercase tracking-[0.16em] text-muted-foreground">Unconfirmed similarity</p>
                        <p className="font-mono text-4xl text-primary">{detail.topConfidence === null ? "—" : detail.topConfidence.toFixed(2)}</p>
                        <p className="text-sm text-muted-foreground">
                          {detail.purposeCode} · {detail.legalBasis} · {detail.datasetId}
                        </p>
                      </div>
                      <Badge variant={detail.finalDecision ? "default" : "outline"}>
                        {detail.finalDecision ? `Human decision: ${detail.finalDecision}` : "Waiting for a person"}
                      </Badge>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {detail.searchedBy.id === me?.id
                        ? "You ran this search, so another reviewer has to decide it."
                        : `Searched by ${detail.searchedBy.displayName}.`}
                    </p>
                    <div className="space-y-3">
                      {detail.candidates.map((candidate) => (
                        <label key={candidate.cid} className="block rounded-md border border-border p-3">
                          <div className="flex items-center justify-between gap-3">
                            <span className="font-medium">
                              {candidate.rank}. {candidate.displayName}
                            </span>
                            <span className="flex items-center gap-2">
                              {candidate.consentStatus && candidate.consentStatus !== "granted" && (
                                <Badge variant="danger">{candidate.consentStatus === "expired" ? "Consent expired" : "Consent withdrawn"}</Badge>
                              )}
                              <span className="font-mono text-sm">{candidate.confidence.toFixed(2)}</span>
                            </span>
                          </div>
                          <p className="mt-1 font-mono text-xs text-muted-foreground">{candidate.cid}</p>
                          <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
                            {candidate.evidence.map((item) => (
                              <li key={`${candidate.cid}-${item.kind}-${item.summary}`}>{item.summary}</li>
                            ))}
                          </ul>
                          {detail.status === "pending" && candidate.consentStatus && candidate.consentStatus !== "granted" && (
                            <p className="mt-2 text-sm text-muted-foreground">
                              This person’s consent no longer covers this search, so a confirmation would be refused. Reject or mark the review inconclusive.
                            </p>
                          )}
                          {detail.status === "pending" && (!candidate.consentStatus || candidate.consentStatus === "granted") && (
                            <span className="mt-2 flex items-center gap-2 text-sm">
                              <input
                                type="radio"
                                name="candidate"
                                checked={selectedCid === candidate.cid}
                                onChange={() => setSelectedCid(candidate.cid)}
                              />
                              Select if confirming
                            </span>
                          )}
                        </label>
                      ))}
                      {detail.candidates.length === 0 && <p className="text-sm">No candidate was returned. Reject or mark the review inconclusive.</p>}
                    </div>
                    {detail.status === "pending" && (
                      <div className="space-y-2">
                        <Label htmlFor="notes">Decision note</Label>
                        <Textarea
                          id="notes"
                          value={notes}
                          maxLength={NOTE_MAX}
                          onChange={(event) => setNotes(event.target.value)}
                          placeholder="Why are you confirming, rejecting, or leaving this inconclusive?"
                        />
                        <div className="flex flex-wrap gap-2">
                          <Button disabled={!canDecide || busy || !noteOk || !confirmable} onClick={() => decide("confirm")}>
                            Confirm
                          </Button>
                          <Button variant="outline" disabled={!canDecide || busy || !noteOk} onClick={() => decide("reject")}>
                            Reject
                          </Button>
                          <Button variant="secondary" disabled={!canDecide || busy || !noteOk} onClick={() => decide("inconclusive")}>
                            Inconclusive
                          </Button>
                        </div>
                        {canDecide && noteShort > 0 && (
                          <p data-testid="note-hint" className="text-xs text-muted-foreground">
                            {noteShort === 1 ? "Write 1 more character in the note to decide." : `Write ${noteShort} more characters in the note to decide.`}
                          </p>
                        )}
                        {canDecide && noteShort === 0 && !noteOk && (
                          <p data-testid="note-hint" className="text-xs text-muted-foreground">A decision note must be readable text.</p>
                        )}
                        {canDecide && noteOk && !confirmable && (
                          <p className="text-xs text-muted-foreground">Select a candidate to confirm. Reject and inconclusive need no selection.</p>
                        )}
                        {me?.role !== "reviewer" && <p className="text-sm text-muted-foreground">Only a Cumulus ID with the reviewer role can record a decision.</p>}
                      </div>
                    )}
                    {detail.notes && <p className="text-sm">Recorded note: {detail.notes}</p>}
                    {receipt && <p className="rounded-md border border-primary/40 bg-primary/10 p-3 font-mono text-xs">{receipt.message} <span>{`Audit hash ${receipt.hash}.`}</span></p>}
                  </CardContent>
                </Card>
              )}
              {error && <p className="mt-3 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm">{typeof error === "string" ? error : <>{error.text} <span>{error.note}</span></>}</p>}
            </section>
          </>
        )}
      </main>
      <footer className="app-footer">
        <FirmSuite product="eidetic" compact />
        Infinitum Corporation® · 1629 K Street NW, Suite 300, Washington, D.C. · 202-729-9509 · info@theinfinitumcorporation.com
        <span className="mt-1 block">Signed in with Cumulus ID. Templates never reach this desk.</span>
      </footer>
    </div>
  );
}
