// © Infinitum Corporation®. All rights reserved.
import { FirmSuite } from "./firm/FirmSuite";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input, Label, RavenMark } from "@eidetic/ui";
import { CidAccount, CidSignIn } from "./CidSignIn";
import { cidToken, useCumulusId } from "./cid";
import { Billing } from "./Billing";
import { Usage } from "./Usage";

interface Me {
  id: string;
  displayName: string;
  role: string;
}

interface Purpose {
  code: string;
  title: string;
  description: string;
  edition: string;
  legalBases: string[];
  datasetIds: string[];
  allowedRoles: string[];
  active: boolean;
}

interface SubjectView {
  cid: string;
  displayName: string;
  status: "active" | "withdrawn";
  consents: Array<{ purposeCode: string; status: string; datasetIds: string[]; expiresAt?: string | null; expired?: boolean }>;
  template: { present: boolean; quality: number | null };
}

interface AuditEntry {
  seq: number;
  action: string;
  hash: string;
  prevHash: string;
  attestation: { message?: string; matchRan?: boolean; code?: string };
}

interface Seam {
  system: string;
  status: string;
  summary: string;
}

interface GeoRoutingView {
  geoRouting: boolean;
  processOptIn: boolean;
  active: boolean;
  identityMatch: false;
}

const LEGAL_BASIS_OPTIONS = ["consent", "contract", "legal_obligation"] as const;
const ROLE_OPTIONS = ["operator", "reviewer", "admin", "auditor"] as const;
const EMPTY_ENROLL_FORM = { displayName: "Avery Quinn", fixtureId: "avery-quinn", purposeCodes: ["record_reconciliation"] as string[], validDays: "0" };

const EMPTY_PURPOSE = {
  code: "",
  title: "",
  description: "",
  edition: "business",
  legalBases: ["consent"] as string[],
  datasets: "",
  allowedRoles: ["operator"] as string[],
  // Set when the form edits an existing purpose: the code is fixed and its active state is kept.
  editing: false,
  active: true,
};

const AUDIT_ACTIONS = [
  { value: "enroll", label: "Enrollments" },
  { value: "withdraw", label: "Withdrawals" },
  { value: "search", label: "Searches" },
  { value: "review", label: "Review decisions" },
  { value: "purpose_upsert", label: "Purpose changes" },
  { value: "subject_access", label: "Subject access reports" },
  { value: "consent_lapsed", label: "Lapsed-consent purges" },
  { value: "consent_renewed", label: "Consent renewals" },
  { value: "audit_export", label: "Audit exports" },
  { value: "bias_evaluation", label: "Bias evaluations" },
];

// Consent that runs out within this many days is flagged on the ledger so an admin can ask the person to renew.
const EXPIRING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

type ConsentView = SubjectView["consents"][number];

// One line per purpose: a renewal adds a grant next to the old one, so show the grant that runs longest.
function latestConsents(consents: ConsentView[]): ConsentView[] {
  const rank = (consent: ConsentView) =>
    (consent.status === "granted" ? 2 : 0) * 1e15 + (consent.expiresAt ? new Date(consent.expiresAt).getTime() : 1e15 - 1);
  const best = new Map<string, ConsentView>();
  for (const consent of consents) {
    const seen = best.get(consent.purposeCode);
    if (!seen || rank(consent) > rank(seen)) best.set(consent.purposeCode, consent);
  }
  return [...best.values()];
}

function daysLeft(consent: ConsentView, now: number): number | null {
  if (consent.status !== "granted" || consent.expired || !consent.expiresAt) return null;
  return Math.max(0, Math.ceil((new Date(consent.expiresAt).getTime() - now) / DAY_MS));
}

function auditPath(action: string, limit: number): string {
  return `/v1/audit?limit=${limit}${action ? `&action=${encodeURIComponent(action)}` : ""}`;
}

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);

/** A refusal for a success reply the desk cannot show: transient, like a bad gateway, so the sign-in is kept. */
function faultyReply(): Error {
  const error = new Error("Request failed (502)") as Error & { status?: number };
  error.status = 502;
  return error;
}

// Checks for every field the desk shows, so an entry from a faulty or mismatched reply is left out instead of
// crashing the desk.
function isMe(value: unknown): value is Me {
  return record(value) && text(value.id) && text(value.displayName) && text(value.role);
}

function isPurpose(value: unknown): value is Purpose {
  return (
    record(value) &&
    text(value.code) &&
    text(value.title) &&
    text(value.description) &&
    text(value.edition) &&
    texts(value.legalBases) &&
    texts(value.datasetIds) &&
    texts(value.allowedRoles) &&
    typeof value.active === "boolean"
  );
}

function isSubject(value: unknown): value is SubjectView {
  return (
    record(value) &&
    text(value.cid) &&
    text(value.displayName) &&
    (value.status === "active" || value.status === "withdrawn") &&
    record(value.template) &&
    typeof value.template.present === "boolean" &&
    Array.isArray(value.consents) &&
    value.consents.every(
      (consent) =>
        record(consent) &&
        text(consent.purposeCode) &&
        text(consent.status) &&
        texts(consent.datasetIds) &&
        (consent.expiresAt === undefined || consent.expiresAt === null || text(consent.expiresAt)) &&
        (consent.expired === undefined || typeof consent.expired === "boolean"),
    )
  );
}

function isAuditEntry(value: unknown): value is AuditEntry {
  return (
    record(value) &&
    typeof value.seq === "number" &&
    Number.isInteger(value.seq) &&
    text(value.action) &&
    text(value.hash) &&
    record(value.attestation) &&
    (value.attestation.message === undefined || text(value.attestation.message))
  );
}

function isSeam(value: unknown): value is Seam {
  return record(value) && text(value.system) && text(value.status) && text(value.summary);
}

function isGeoRouting(value: unknown): value is GeoRoutingView {
  return (
    record(value) &&
    typeof value.geoRouting === "boolean" &&
    typeof value.processOptIn === "boolean" &&
    typeof value.active === "boolean" &&
    value.identityMatch === false
  );
}

/** A page of the audit log; a reply without a list of entries or a usable cursor is refused as faulty. */
function auditPage(body: { entries?: unknown; nextBefore?: unknown }): { entries: AuditEntry[]; nextBefore: number | null } {
  const { entries, nextBefore } = body;
  if (!Array.isArray(entries) || !(nextBefore === null || nextBefore === undefined || (typeof nextBefore === "number" && Number.isInteger(nextBefore)))) {
    throw faultyReply();
  }
  return { entries: entries.filter(isAuditEntry), nextBefore: nextBefore ?? null };
}

/** The API's refusal message, when the reply carries one as text (a proxy or a faulty reply may not). */
function apiMessage(body: unknown): string | undefined {
  const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === "string" && message ? message : undefined;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const used = cidToken() ?? "";
  const response = await fetch(path, {
    ...init,
    headers: {
      authorization: `Bearer ${used}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  // The issuer no longer accepts this sign-in (revoked, or expired before the account bar noticed). Tell the desk, so
  // it shows the sign-in card instead of failing every call with the old token.
  // The token used travels with the event, so a late 401 for an older token cannot sign out a newer session.
  if (response.status === 401) window.dispatchEvent(new CustomEvent(UNAUTHENTICATED, { detail: { message: apiMessage(body), token: used } }));
  if (!response.ok) {
    const error = new Error(apiMessage(body) ?? `Request failed (${response.status})`) as Error & { status?: number };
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

/** A refusal that clears with time (the API or the sign-in issuer busy or down), not a verdict on who is signed in. */
function isTransient(reason: unknown): boolean {
  const status = (reason as { status?: number } | null)?.status;
  return status === 429 || (status !== undefined && status >= 500);
}

const UNAUTHENTICATED = "eidetic-unauthenticated";

export function App() {
  const [health, setHealth] = useState<"loading" | "up" | "down">("loading");
  const [edition, setEdition] = useState<string>("");
  const [milEnabled, setMilEnabled] = useState(true); // billing stays hidden until the API says this is not a MIL deployment
  const [purposes, setPurposes] = useState<Purpose[]>([]);
  const [subjects, setSubjects] = useState<SubjectView[]>([]);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [olderThan, setOlderThan] = useState<number | null>(null);
  const [auditAction, setAuditAction] = useState("");
  // Audit pages arrive out of order (a first load, a filter change, "load older"): only the newest request's page is
  // shown, so an unfiltered page never lands under a filter. The ref holds the filter the newest request used.
  const auditRequest = useRef(0);
  const auditActionRef = useRef("");
  const [verify, setVerify] = useState<string>("Audit chain has not been checked this session.");
  const [swept, setSwept] = useState<string | null>(null);
  const [ledgerFilter, setLedgerFilter] = useState("");
  const [retiring, setRetiring] = useState<string | null>(null);
  const [pendingByPurpose, setPendingByPurpose] = useState<Record<string, number>>({});
  const [seams, setSeams] = useState<Seam[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [biasNote, setBiasNote] = useState<string | null>(null);
  const [geoRouting, setGeoRouting] = useState<GeoRoutingView | null>(null);
  const [busy, setBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [renewing, setRenewing] = useState<{ cid: string; purposeCode: string; until: string } | null>(null);
  const [draft, setDraft] = useState<typeof EMPTY_PURPOSE | null>(null);
  const { token } = useCumulusId();
  const [me, setMe] = useState<Me | null>(null);
  const [meError, setMeError] = useState<string | null>(null);
  const meRef = useRef<Me | null>(null);
  meRef.current = me;
  const [form, setForm] = useState(EMPTY_ENROLL_FORM);
  // Whose lists are on screen (see the effect that loads them on sign-in).
  const shownFor = useRef<string | null>(null);

  async function reload() {
    // Each list loads on its own: one failed call (a timeout, a role refusal) must not blank the others.
    // The first failure is still reported.
    const auditTicket = ++auditRequest.current;
    const loadingFor = meRef.current?.id ?? null;
    const [purposeBody, subjectBody, auditBody, seamBody, editionBody] = await Promise.allSettled([
      api<{ purposes?: unknown }>("/v1/purposes"),
      api<{ subjects?: unknown }>("/v1/subjects"),
      api<{ entries?: unknown; nextBefore?: unknown }>(auditPath(auditActionRef.current, 8)).then(auditPage),
      api<{ seams?: unknown }>("/v1/seams"),
      api<{ mil: { enabled: boolean; workflows: string; product: string } }>("/v1/edition"),
    ]);
    // Someone else signed in while these were loading: they belong to the previous person's desk. Checked again
    // after every later wait, since the switch can land during any of them.
    const switched = () => (meRef.current?.id ?? null) !== loadingFor;
    if (switched()) return;
    const list = (value: unknown) => (Array.isArray(value) ? value : []);
    if (purposeBody.status === "fulfilled") setPurposes(list(purposeBody.value.purposes).filter(isPurpose));
    if (subjectBody.status === "fulfilled") setSubjects(list(subjectBody.value.subjects).filter(isSubject));
    if (auditBody.status === "fulfilled" && auditTicket === auditRequest.current) {
      setEntries(auditBody.value.entries);
      setOlderThan(auditBody.value.nextBefore);
    }
    if (seamBody.status === "fulfilled") setSeams(list(seamBody.value.seams).filter(isSeam));
    const mil = editionBody.status === "fulfilled" ? (editionBody.value as { mil?: unknown }).mil : undefined;
    if (record(mil) && typeof mil.enabled === "boolean" && text(mil.workflows) && text(mil.product)) {
      setMilEnabled(mil.enabled);
      setEdition(`${mil.product} flag ${mil.enabled ? "on" : "off"} · ${mil.workflows}`);
    }
    const failed = [purposeBody, subjectBody, auditBody, seamBody, editionBody].find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    // Pending reviews per purpose, so retiring a purpose can say what it leaves stranded.
    try {
      const pending = await api<{ reviews?: unknown }>("/v1/reviews?status=pending");
      if (switched()) return;
      // No prototype: "constructor" is a valid purpose code and must not read Object's own member as a count.
      const counts: Record<string, number> = Object.create(null);
      for (const review of Array.isArray(pending.reviews) ? pending.reviews : []) {
        if (record(review) && text(review.purposeCode)) counts[review.purposeCode] = (counts[review.purposeCode] ?? 0) + 1;
      }
      setPendingByPurpose(counts);
    } catch {
      if (switched()) return;
      setPendingByPurpose({});
    }
    try {
      const routing = await api<unknown>("/v1/settings/geo-routing");
      if (switched()) return;
      if (!isGeoRouting(routing)) throw faultyReply();
      setGeoRouting(routing);
    } catch {
      if (switched()) return;
      setGeoRouting({ geoRouting: false, processOptIn: false, active: false, identityMatch: false });
    }
    if (failed) throw failed.reason;
  }

  useEffect(() => {
    fetch("/v1/health")
      .then((response) => {
        if (!response.ok) throw new Error("down");
        setHealth("up");
      })
      .catch(() => setHealth("down"));
  }, []);

  useEffect(() => {
    setMeError(null);
    if (health !== "up" || !token) {
      setMe(null);
      return;
    }
    // A refreshed token for the same person keeps the desk mounted, so a half-filled form is not lost. The actor is
    // replaced only when the API answers for someone else.
    let current = true;
    api<{ actor?: unknown }>("/v1/me")
      .then((body) => {
        // A reply without a usable actor is the API's fault, not a refusal of this sign-in: transient, as a 502.
        if (!isMe(body.actor)) throw faultyReply();
        const actor = body.actor;
        if (actor.role !== "admin" && actor.role !== "auditor") {
          throw new Error(`This Cumulus ID is a ${actor.role}. The purpose desk needs the admin or auditor role.`);
        }
        if (current) setMe((previous) => (previous && previous.id === actor.id && previous.role === actor.role ? previous : actor));
      })
      .catch((reason: Error) => {
        if (!current) return;
        // A transient failure while re-checking a refreshed token keeps the person signed in (and their unsaved
        // work); the reason shows as an ordinary error. Only a real refusal, or no session yet, shows the sign-in card.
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
      if (detail.token !== (cidToken() ?? "")) return; // answered for a token the desk no longer uses
      setMe(null);
      setMeError(detail.message ?? "Sign in with Cumulus ID.");
    };
    window.addEventListener(UNAUTHENTICATED, onUnauthenticated);
    return () => window.removeEventListener(UNAUTHENTICATED, onUnauthenticated);
  }, []);

  useEffect(() => {
    if (!me) return;
    // Someone else signed in on this desk: the previous person's lists, ledger, filters and half-filled forms are
    // cleared before anything loads, so a list this person may not read cannot keep showing the previous one's.
    if (shownFor.current !== null && shownFor.current !== me.id) {
      auditRequest.current++; // an audit page still in flight for the previous person is dropped
      auditActionRef.current = "";
      setAuditAction("");
      setPurposes([]);
      setSubjects([]);
      setEntries([]);
      setOlderThan(null);
      setSeams([]);
      setPendingByPurpose({});
      setGeoRouting(null);
      setVerify("Audit chain has not been checked this session.");
      setSwept(null);
      setLedgerFilter("");
      setRetiring(null);
      setBiasNote(null);
      setWithdrawing(null);
      setRenewing(null);
      setDraft(null);
      setForm(EMPTY_ENROLL_FORM);
      setError(null);
    }
    shownFor.current = me.id;
    reload().catch((reason: Error) => setError(reason.message));
  }, [me]);

  async function enroll(event: FormEvent) {
    event.preventDefault();
    // Only purposes the form still offers: a default or ticked purpose that was retired since has no box to untick.
    const offered = form.purposeCodes.filter((code) =>
      purposes.some((purpose) => purpose.code === code && purpose.active && purpose.legalBases.includes("consent")),
    );
    if (offered.length === 0) {
      setError("Choose at least one purpose the person is consenting to.");
      return;
    }
    // "0" means the consent lasts until the subject withdraws it.
    const expiresAt = form.validDays === "0" ? undefined : new Date(Date.now() + Number(form.validDays) * 86_400_000).toISOString();
    setBusy(true);
    setError(null);
    try {
      await api("/v1/subjects", {
        method: "POST",
        body: JSON.stringify({
          displayName: form.displayName,
          legalBasis: "consent",
          // One grant per purpose, each covering the datasets that purpose was published with.
          purposes: offered.map((purposeCode) => ({
            purposeCode,
            datasetIds: purposes.find((purpose) => purpose.code === purposeCode)?.datasetIds ?? [],
            expiresAt,
          })),
          fixtureId: form.fixtureId,
          recordAttributes: { site: "Washington" },
        }),
      });
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Publish a new purpose, or retire / reinstate one. The API validates codes and scope and audits each change.
  async function savePurpose(purpose: Purpose) {
    setBusy(true);
    setError(null);
    try {
      await api("/v1/purposes", { method: "POST", body: JSON.stringify(purpose) });
      await reload();
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function publishDraft(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const datasetIds = draft.datasets.split(",").map((item) => item.trim()).filter(Boolean);
    const saved = await savePurpose({
      code: draft.code.trim(),
      title: draft.title.trim(),
      description: draft.description.trim(),
      edition: draft.edition,
      legalBases: draft.legalBases,
      datasetIds,
      allowedRoles: draft.allowedRoles,
      active: draft.active,
    });
    if (saved) setDraft(null);
  }

  async function withdraw(subject: SubjectView) {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/subjects/${encodeURIComponent(subject.cid)}/withdraw`, { method: "POST", body: "{}" });
      setWithdrawing(null);
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
      // A refusal usually means the record changed elsewhere (another admin withdrew it): show it as it now stands.
      void reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  async function withdrawPurpose(subject: SubjectView, purposeCode: string) {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/subjects/${encodeURIComponent(subject.cid)}/consents/${encodeURIComponent(purposeCode)}/withdraw`, {
        method: "POST",
        body: "{}",
      });
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
      // A refusal usually means the record changed elsewhere (another admin withdrew it): show it as it now stands.
      void reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  // Open the renewal form with a date one year past the current expiry (or past today, if it already lapsed).
  function startRenewal(subject: SubjectView, consent: ConsentView) {
    const from = Math.max(Date.now(), consent.expiresAt ? new Date(consent.expiresAt).getTime() : Date.now());
    setRenewing({ cid: subject.cid, purposeCode: consent.purposeCode, until: new Date(from + 365 * DAY_MS).toISOString().slice(0, 10) });
  }

  async function renew() {
    if (!renewing) return;
    setBusy(true);
    setError(null);
    try {
      // The date is the last day the consent covers, through the end of that day (UTC).
      const expiresAt = new Date(`${renewing.until}T23:59:59.000Z`).toISOString();
      await api(`/v1/subjects/${encodeURIComponent(renewing.cid)}/consents/${encodeURIComponent(renewing.purposeCode)}/renew`, {
        method: "POST",
        body: JSON.stringify({ expiresAt }),
      });
      setRenewing(null);
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
      // A refusal usually means the record changed elsewhere (another admin withdrew it): show it as it now stands.
      void reload().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  // Show only one kind of audit entry. The API filters, so paging stays exact.
  async function filterAudit(action: string) {
    setAuditAction(action);
    auditActionRef.current = action;
    const ticket = ++auditRequest.current;
    setBusy(true);
    setError(null);
    try {
      const page = auditPage(await api<{ entries?: unknown; nextBefore?: unknown }>(auditPath(action, 8)));
      if (ticket !== auditRequest.current) return;
      setEntries(page.entries);
      setOlderThan(page.nextBefore);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function loadOlder() {
    if (olderThan === null) return;
    const ticket = ++auditRequest.current;
    setBusy(true);
    setError(null);
    try {
      const page = auditPage(await api<{ entries?: unknown; nextBefore?: unknown }>(`${auditPath(auditActionRef.current, 20)}&before=${olderThan}`));
      if (ticket !== auditRequest.current) return;
      setEntries((current) => [...current, ...page.entries]);
      setOlderThan(page.nextBefore);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Subject access request: download one person's consents and audit activity as JSON. The API audits the export.
  async function downloadAccessReport(subject: SubjectView) {
    setBusy(true);
    setError(null);
    try {
      const report = await api<unknown>(`/v1/subjects/${encodeURIComponent(subject.cid)}/access-report`);
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `access-report-${subject.cid.replace("cid://infinitum/", "")}.json`;
      link.click();
      URL.revokeObjectURL(url);
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // The whole log as a signed export that `pnpm audit:verify -- --file` checks offline. The API audits the export.
  async function downloadAuditExport() {
    setBusy(true);
    setError(null);
    try {
      const exported = await api<unknown>("/v1/audit/export");
      const blob = new Blob([`${JSON.stringify(exported, null, 2)}
`], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `eidetic-audit-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Purge sealed templates for people whose consent has all lapsed. The API audits each purge.
  async function sweepLapsed() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ purged?: unknown }>("/v1/consents/sweep", { method: "POST", body: "{}" });
      if (!Array.isArray(result.purged)) {
        // The sweep ran, but the reply does not say what it purged: report the faulty reply and show the new state.
        setSwept(null);
        setError(faultyReply().message);
        await reload();
        return;
      }
      setSwept(result.purged.length === 0
          ? "No lapsed consent. Nothing was purged."
          : result.purged.length === 1
            ? "Purged 1 template with lapsed consent."
            : `Purged ${result.purged.length} templates with lapsed consent.`);
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function checkChain() {
    setBusy(true);
    setError(null);
    try {
      const proof = await api<{ ok?: unknown; entries?: unknown; head?: unknown }>("/v1/audit/verify");
      // Only an explicit true with a whole entry count reads as intact: a faulty reply ("false" as text, a missing
      // field) must never be shown as a verified chain.
      const intact = proof.ok === true && typeof proof.entries === "number" && Number.isInteger(proof.entries) && (proof.head === null || text(proof.head));
      if (!intact && proof.ok !== false) throw faultyReply();
      setVerify(intact ? `Chain intact across ${proof.entries} entries. Head ${proof.head ?? "empty"}.` : "Chain verification failed.");
    } catch (reason) {
      // A check that got no usable answer must not leave an earlier "Chain intact" on screen beside the error.
      setVerify("Audit chain has not been checked this session.");
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleGeoRouting() {
    if (!geoRouting) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api<unknown>("/v1/settings/geo-routing", {
        method: "PUT",
        body: JSON.stringify({ geoRouting: !geoRouting.geoRouting }),
      });
      if (!isGeoRouting(next)) throw faultyReply();
      setGeoRouting(next);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runBias() {
    setBusy(true);
    setError(null);
    try {
      const report = await api<{ note?: unknown; metrics?: { demographic_parity_difference?: unknown; equalized_odds_difference?: unknown } }>(
        "/v1/bias/evaluations",
        {
          method: "POST",
          body: JSON.stringify({
            releaseId: "mvp-0",
            cases: [
              { id: "a1", group: "cohort-a", expectedCid: "cid://infinitum/one", predictedCid: "cid://infinitum/one", confidence: 0.9 },
              { id: "a2", group: "cohort-a", expectedCid: null, predictedCid: null, confidence: 0.1 },
              { id: "b1", group: "cohort-b", expectedCid: "cid://infinitum/one", predictedCid: null, confidence: 0.2 },
              { id: "b2", group: "cohort-b", expectedCid: null, predictedCid: "cid://infinitum/two", confidence: 0.4 },
            ],
          }),
        },
      );
      const metrics = report.metrics;
      if (
        !text(report.note) ||
        !record(metrics) ||
        typeof metrics.demographic_parity_difference !== "number" ||
        typeof metrics.equalized_odds_difference !== "number"
      ) {
        throw faultyReply();
      }
      setBiasNote(
        `${report.note} Demographic parity difference ${metrics.demographic_parity_difference}. Equalized odds difference ${metrics.equalized_odds_difference}.`,
      );
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const now = Date.now();
  const expiringSoon = subjects
    .filter((subject) => subject.status === "active")
    .flatMap((subject) => latestConsents(subject.consents))
    .filter((consent) => {
      const left = daysLeft(consent, now);
      return left !== null && left <= EXPIRING_DAYS;
    }).length;

  // Filter the ledger on this desk only. Matches name, CID, purpose code and status, ignoring case.
  const needle = ledgerFilter.trim().toLowerCase();
  const visibleSubjects = needle
    ? subjects.filter((subject) =>
        [subject.displayName, subject.cid, subject.status, ...subject.consents.map((consent) => consent.purposeCode)].some((field) =>
          field.toLowerCase().includes(needle),
        ),
      )
    : subjects;

  // Auditors get the same desk read-only: purposes, the consent ledger, access reports and the audit chain,
  // with every control that changes something hidden. The API refuses those calls for auditors anyway.
  const isAdmin = me?.role === "admin";

  return (
    <div className="min-h-screen">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="app-bar">
        <a className="app-wordmark" href="/">
          <RavenMark className="raven-mark" />
          ei·det·ic<sup className="tm">™</sup>
        </a>
        <nav className="app-nav" aria-label="Main">
          <a href="/" aria-current="page">Purpose desk</a>
        </nav>
        <CidAccount />
      </header>
      <main id="main" className="app-main grid gap-4">
        <div className="app-head">
          <div>
            <h1>Purpose desk</h1>
            <p className="max-w-2xl">Publish purposes, record consent, and read the hash chain. Biometric templates stay in the sealed store.</p>
            {me && !isAdmin && (
              <p className="mt-2">
                <Badge variant="outline">Read only · {me.role}</Badge>
              </p>
            )}
          </div>
        </div>
        {health === "loading" && <p className="text-muted-foreground">Checking the API…</p>}
        {health === "down" && (
          <Card>
            <CardContent className="pt-5">The API is not reachable. Start Postgres and <code className="font-mono">pnpm dev</code>, then reload.</CardContent>
          </Card>
        )}
        {health === "up" && !me && (
          <CidSignIn desk="purpose" error={meError} signedIn={Boolean(token)} />
        )}
        {health === "up" && me && (
          <>
            {error && <p className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm">{error}</p>}
            <section className="grid gap-4 md:grid-cols-2">
              <Card className={isAdmin ? undefined : "md:col-span-2"}>
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <CardTitle>Purposes</CardTitle>
                    {isAdmin && !draft && (
                      <Button variant="outline" disabled={busy} onClick={() => setDraft({ ...EMPTY_PURPOSE })}>
                        Publish a purpose
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  {purposes.length === 0 && <p className="text-sm text-muted-foreground">No purposes published yet.</p>}
                  {purposes.map((purpose) => (
                    <div key={purpose.code} className="rounded-md border border-border p-3 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">{purpose.title}</span>
                        <span className="flex items-center gap-2">
                          {!purpose.active && <Badge variant="danger">Retired</Badge>}
                          <Badge variant="outline">{purpose.edition}</Badge>
                        </span>
                      </div>
                      <p className="mt-1 text-muted-foreground">{purpose.description}</p>
                      <p className="mt-2 font-mono text-xs text-muted-foreground">
                        {purpose.code} · {purpose.legalBases.join(", ")} · {purpose.datasetIds.join(", ")} · {purpose.allowedRoles.join(", ")}
                      </p>
                      {isAdmin && (<>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button
                          variant="outline"
                          disabled={busy || Boolean(draft)}
                          onClick={() =>
                            setDraft({
                              code: purpose.code,
                              title: purpose.title,
                              description: purpose.description,
                              edition: purpose.edition,
                              legalBases: [...purpose.legalBases],
                              datasets: purpose.datasetIds.join(", "),
                              allowedRoles: [...purpose.allowedRoles],
                              editing: true,
                              active: purpose.active,
                            })
                          }
                        >
                          Edit
                        </Button>
                        {purpose.active ? (
                          retiring !== purpose.code && (
                            <Button variant="outline" disabled={busy} onClick={() => setRetiring(purpose.code)}>
                              Retire
                            </Button>
                          )
                        ) : (
                          <Button variant="outline" disabled={busy} onClick={() => savePurpose({ ...purpose, active: true })}>
                            Reinstate
                          </Button>
                        )}
                      </div>
                      {retiring === purpose.code && (
                        <div className="mt-2 space-y-2 rounded-md border border-destructive/50 bg-destructive/10 p-3" data-testid="retire-confirm">
                          <p>New searches under this purpose will be refused.</p>
                          {(pendingByPurpose[purpose.code] ?? 0) > 0 && (
                            <p className="font-medium">
                              {pendingByPurpose[purpose.code] === 1
                                ? "1 review under this purpose is still waiting. A reviewer will not be able to confirm it, only reject it or mark it inconclusive."
                                : `${pendingByPurpose[purpose.code]} reviews under this purpose are still waiting. A reviewer will not be able to confirm them, only reject them or mark them inconclusive.`}
                            </p>
                          )}
                          <div className="flex flex-wrap gap-2">
                            <Button
                              variant="destructive"
                              disabled={busy}
                              onClick={async () => {
                                if (await savePurpose({ ...purpose, active: false })) setRetiring(null);
                              }}
                            >
                              Retire purpose
                            </Button>
                            <Button variant="outline" onClick={() => setRetiring(null)}>
                              Cancel
                            </Button>
                          </div>
                        </div>
                      )}
                      </>
                      )}
                    </div>
                  ))}
                  {draft && (
                    <form className="space-y-3 rounded-md border border-border p-3" onSubmit={publishDraft}>
                      {draft.editing && (
                        <p className="text-xs text-muted-foreground">
                          {`Editing ${draft.code}. Changes apply to new enrollments and searches. Consent already given keeps the datasets it named.`}
                        </p>
                      )}
                      <div>
                        <Label htmlFor="purpose-code">Code</Label>
                        <Input
                          id="purpose-code"
                          placeholder="visitor_check_in"
                          value={draft.code}
                          disabled={draft.editing}
                          onChange={(event) => setDraft({ ...draft, code: event.target.value })}
                        />
                      </div>
                      <div>
                        <Label htmlFor="purpose-title">Title</Label>
                        <Input id="purpose-title" value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
                      </div>
                      <div>
                        <Label htmlFor="purpose-description">What it is for</Label>
                        <Input
                          id="purpose-description"
                          value={draft.description}
                          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                        />
                      </div>
                      <div>
                        <Label htmlFor="purpose-edition">Edition</Label>
                        <select
                          id="purpose-edition"
                          className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3"
                          value={draft.edition}
                          onChange={(event) => setDraft({ ...draft, edition: event.target.value })}
                        >
                          <option value="business">Business</option>
                          <option value="civilian">Civilian</option>
                          {milEnabled && <option value="mil">MIL</option>}
                        </select>
                      </div>
                      <div>
                        <Label htmlFor="purpose-datasets">Datasets (comma-separated codes)</Label>
                        <Input
                          id="purpose-datasets"
                          placeholder="visitor_log"
                          value={draft.datasets}
                          onChange={(event) => setDraft({ ...draft, datasets: event.target.value })}
                        />
                      </div>
                      <fieldset>
                        <legend className="text-sm font-medium">Legal bases</legend>
                        <div className="mt-1 flex flex-wrap gap-3 text-sm">
                          {LEGAL_BASIS_OPTIONS.map((basis) => (
                            <label key={basis} className="flex items-center gap-1">
                              <input
                                type="checkbox"
                                checked={draft.legalBases.includes(basis)}
                                onChange={() => setDraft({ ...draft, legalBases: toggle(draft.legalBases, basis) })}
                              />
                              {basis}
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      <fieldset>
                        <legend className="text-sm font-medium">Roles that may search</legend>
                        <div className="mt-1 flex flex-wrap gap-3 text-sm">
                          {ROLE_OPTIONS.map((role) => (
                            <label key={role} className="flex items-center gap-1">
                              <input
                                type="checkbox"
                                checked={draft.allowedRoles.includes(role)}
                                onChange={() => setDraft({ ...draft, allowedRoles: toggle(draft.allowedRoles, role) })}
                              />
                              {role}
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      <div className="flex gap-2">
                        <Button type="submit" disabled={busy}>
                          {draft.editing ? "Save changes" : "Publish"}
                        </Button>
                        <Button type="button" variant="outline" onClick={() => setDraft(null)}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  )}
                </CardContent>
              </Card>
              {isAdmin && (
              <Card>
                <CardHeader>
                  <CardTitle>Enroll a synthetic subject</CardTitle>
                </CardHeader>
                <CardContent>
                  <form className="space-y-3" onSubmit={enroll}>
                    <div>
                      <Label htmlFor="name">Display name</Label>
                      <Input id="name" value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} />
                    </div>
                    <div>
                      <Label htmlFor="fixture">Synthetic fixture</Label>
                      <Input id="fixture" value={form.fixtureId} onChange={(event) => setForm({ ...form, fixtureId: event.target.value })} />
                    </div>
                    <fieldset>
                      <legend className="text-sm font-medium">Purposes the person consents to</legend>
                      <div className="mt-1 space-y-1 text-sm">
                        {purposes
                          .filter((purpose) => purpose.active && purpose.legalBases.includes("consent"))
                          .filter((purpose) => purpose.edition !== "mil" || milEnabled)
                          .map((purpose) => (
                            <label key={purpose.code} className="flex items-center gap-2">
                              <input
                                type="checkbox"
                                checked={form.purposeCodes.includes(purpose.code)}
                                onChange={() => setForm({ ...form, purposeCodes: toggle(form.purposeCodes, purpose.code) })}
                              />
                              {purpose.title}
                            </label>
                          ))}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">Each purpose gets its own receipt and can be withdrawn on its own.</p>
                    </fieldset>
                    <div>
                      <Label htmlFor="valid">Consent lasts</Label>
                      <select
                        id="valid"
                        className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3"
                        value={form.validDays}
                        onChange={(event) => setForm({ ...form, validDays: event.target.value })}
                      >
                        <option value="0">Until withdrawn</option>
                        <option value="30">For 30 days</option>
                        <option value="90">For 90 days</option>
                        <option value="365">For 1 year</option>
                      </select>
                    </div>
                    <Button type="submit" disabled={busy || form.purposeCodes.length === 0}>
                      Record consent
                    </Button>
                  </form>
                </CardContent>
              </Card>
              )}
            </section>

            <Card>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <CardTitle>Consent ledger</CardTitle>
                  {isAdmin && (
                    <Button variant="outline" disabled={busy} onClick={sweepLapsed}>
                      Purge lapsed templates
                    </Button>
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {swept && <p className="text-sm text-muted-foreground">{swept}</p>}
                {expiringSoon > 0 && (
                  <p className="text-sm text-destructive" data-testid="expiring-soon">
                    {expiringSoon === 1
                      ? `1 consent expires within ${EXPIRING_DAYS} days. Renew it only with the person's agreement.`
                      : `${expiringSoon} consents expire within ${EXPIRING_DAYS} days. Renew them only with the person's agreement.`}
                  </p>
                )}
                {subjects.length === 0 && <p className="text-sm text-muted-foreground">No one is enrolled. Consent is required before a search can run.</p>}
                {subjects.length > 0 && (
                  <div>
                    <Label htmlFor="ledger-filter">Find a person</Label>
                    <Input
                      id="ledger-filter"
                      type="search"
                      placeholder="Name, CID or purpose"
                      value={ledgerFilter}
                      onChange={(event) => setLedgerFilter(event.target.value)}
                    />
                  </div>
                )}
                {subjects.length > 0 && visibleSubjects.length === 0 && (
                  <p className="text-sm text-muted-foreground">No one in the ledger matches that.</p>
                )}
                {ledgerFilter.trim() !== "" && visibleSubjects.length > 0 && (
                  <p className="text-xs text-muted-foreground">{`Showing ${visibleSubjects.length} of ${subjects.length}.`}</p>
                )}
                {visibleSubjects.map((subject) => (
                  <div key={subject.cid} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3">
                    <div>
                      <p className="font-medium">{subject.displayName}</p>
                      <p className="font-mono text-xs text-muted-foreground">{subject.cid}</p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {/* Each piece is its own text node so the language menu can translate it. */}
                        <span>{subject.template.present ? "Template sealed" : "Template purged"}</span>
                        <span> · </span>
                        {subject.consents.length === 0 ? (
                          <span>No consent</span>
                        ) : (
                          latestConsents(subject.consents).map((consent, index) => {
                            const left = daysLeft(consent, now);
                            return (
                              <span key={`${consent.purposeCode}-${index}`}>
                                {index > 0 && <span>, </span>}
                                <span className={left !== null && left <= EXPIRING_DAYS ? "text-destructive" : undefined}>
                                  {consent.expired
                                    ? `${consent.purposeCode} expired`
                                    : consent.status === "withdrawn"
                                      ? `${consent.purposeCode} withdrawn`
                                      : left !== null && left <= EXPIRING_DAYS
                                        ? left === 1
                                          ? `${consent.purposeCode} expires in 1 day`
                                          : `${consent.purposeCode} expires in ${left} days`
                                        : consent.expiresAt
                                          ? `${consent.purposeCode} granted until ${consent.expiresAt.slice(0, 10)}`
                                          : `${consent.purposeCode} granted`}
                                </span>
                              </span>
                            );
                          })
                        )}
                      </p>
                      {(() => {
                        // One button per purpose with granted consent, when there is more than one to choose from.
                        const granted = [...new Set(subject.consents.filter((consent) => consent.status === "granted").map((consent) => consent.purposeCode))];
                        if (subject.status !== "active" || granted.length < 2) return null;
                        return (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {granted.map((purposeCode) => (
                              <Button key={purposeCode} variant="outline" size="sm" disabled={busy} onClick={() => withdrawPurpose(subject, purposeCode)}>
                                {`Withdraw ${purposeCode} only`}
                              </Button>
                            ))}
                          </div>
                        );
                      })()}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                    {isAdmin && subject.status === "active" && subject.template.present && renewing?.cid === subject.cid ? (
                      <form
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void renew();
                        }}
                      >
                        <Label htmlFor={`renew-${subject.cid}`}>{`Renew ${renewing.purposeCode} until`}</Label>
                        <Input
                          id={`renew-${subject.cid}`}
                          type="date"
                          className="w-40"
                          required
                          value={renewing.until}
                          onChange={(event) => setRenewing({ ...renewing, until: event.target.value })}
                        />
                        <Button type="submit" disabled={busy}>
                          Save renewal
                        </Button>
                        <Button type="button" variant="outline" onClick={() => setRenewing(null)}>
                          Cancel
                        </Button>
                      </form>
                    ) : (
                      isAdmin &&
                      subject.status === "active" &&
                      subject.template.present &&
                      latestConsents(subject.consents)
                        .filter((consent) => consent.status === "granted" && consent.expiresAt)
                        .map((consent) => (
                          <Button key={`renew-${consent.purposeCode}`} variant="outline" disabled={busy} onClick={() => startRenewal(subject, consent)}>
                            {`Renew ${consent.purposeCode}`}
                          </Button>
                        ))
                    )}
                    <Button variant="outline" disabled={busy} onClick={() => downloadAccessReport(subject)}>
                      Access report
                    </Button>
                    {subject.status === "withdrawn" ? (
                      <Badge variant="danger">Withdrawn</Badge>
                    ) : !isAdmin ? null : withdrawing === subject.cid ? (
                      <div className="flex gap-2">
                        <Button variant="destructive" disabled={busy} onClick={() => withdraw(subject)}>
                          Purge template
                        </Button>
                        <Button variant="outline" onClick={() => setWithdrawing(null)}>
                          Cancel
                        </Button>
                      </div>
                    ) : (
                      <Button variant="outline" onClick={() => setWithdrawing(subject.cid)}>
                        Withdraw consent
                      </Button>
                    )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Usage key={me.id} api={api} refresh={entries} />

            <section className="grid gap-4 md:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle>Audit chain</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <p className="text-sm text-muted-foreground">{verify}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" disabled={busy} onClick={checkChain}>
                      Verify hash chain
                    </Button>
                    <Button variant="outline" disabled={busy} onClick={downloadAuditExport}>
                      Download signed export
                    </Button>
                  </div>
                  <div>
                    <Label htmlFor="audit-action">Show</Label>
                    <select
                      id="audit-action"
                      className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                      value={auditAction}
                      disabled={busy}
                      onChange={(event) => filterAudit(event.target.value)}
                    >
                      <option value="">Every entry</option>
                      {AUDIT_ACTIONS.map((action) => (
                        <option key={action.value} value={action.value}>
                          {action.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <ul className="space-y-2 text-xs">
                    {entries.length === 0 && <li className="text-muted-foreground">{auditAction ? "No entries of this kind." : "The log is empty."}</li>}
                    {entries.map((entry) => (
                      <li key={entry.seq} className="font-mono text-muted-foreground">
                        {entry.seq} {entry.action} {entry.hash.slice(0, 12)} · {entry.attestation.message}
                      </li>
                    ))}
                  </ul>
                  {olderThan !== null && (
                    <Button variant="outline" disabled={busy} onClick={loadOlder}>
                      Load older entries
                    </Button>
                  )}
                </CardContent>
              </Card>
              {!milEnabled && isAdmin && <Billing signedIn={Boolean(token)} />}
              <Card>
                <CardHeader>
                  <CardTitle>Bias hook and boundaries</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  <p className="text-muted-foreground">{edition}. Personnel identity checks run only with consent and a human reviewer.</p>
                  <div className="rounded-md border border-border p-3">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="geo-routing">Geo routing</Label>
                      <Button
                        id="geo-routing"
                        type="button"
                        variant={geoRouting?.geoRouting ? "secondary" : "outline"}
                        aria-pressed={geoRouting?.geoRouting ?? false}
                        disabled={busy || !geoRouting || !isAdmin}
                        onClick={() => void toggleGeoRouting()}
                      >
                        {geoRouting?.geoRouting ? "On" : "Off"}
                      </Button>
                    </div>
                    <p className="mt-2 text-muted-foreground">
                      Default off. Country and site-category labels for cyber routing. Not used for identity matching.
                      {geoRouting && !geoRouting.processOptIn ? " INFINITUM_GEO_ENABLED is off, so the hook stays inactive." : ""}
                      {geoRouting?.active ? " The hook is active for routing labels only." : ""}
                    </p>
                  </div>
                  {isAdmin && (
                    <Button variant="outline" disabled={busy} onClick={runBias}>
                      Run sample cohort evaluation
                    </Button>
                  )}
                  {biasNote && <p>{biasNote}</p>}
                  <ul className="space-y-2 text-muted-foreground">
                    {seams.map((seam) => (
                      <li key={seam.system}>
                        <span className="text-foreground">{seam.system}</span> · {seam.summary}
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            </section>
          </>
        )}
      </main>
      <footer className="app-footer">
        <FirmSuite product="eidetic" compact />
        Infinitum Corporation® · 1629 K Street NW, Suite 300, Washington, D.C. · 202-729-9509 · info@theinfinitumcorporation.com
      </footer>
    </div>
  );
}
