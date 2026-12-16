// © Infinitum Corporation®. All rights reserved.

import { createHash } from "node:crypto";

export const PRODUCT = "ei·det·ic™";
export const MIL_PRODUCT = "ei·det·ic MIL™";
export const COMPANY = "Infinitum Corporation®";
export const CONTACT_EMAIL = "info@theinfinitumcorporation.com";
export const CONTACT_PHONE = "202-729-9509";

export const ROLES = ["admin", "operator", "reviewer", "auditor"] as const;
export type Role = (typeof ROLES)[number];

export const LEGAL_BASES = ["consent", "contract", "legal_obligation"] as const;
export type LegalBasis = (typeof LEGAL_BASES)[number];

export const EDITIONS = ["civilian", "business", "mil"] as const;
export type Edition = (typeof EDITIONS)[number];

export const DENIAL_CODES = [
  "PURPOSE_REQUIRED",
  "PURPOSE_UNKNOWN",
  "PURPOSE_INACTIVE",
  "ROLE_NOT_PERMITTED",
  "LEGAL_BASIS_REJECTED",
  "DATASET_OUT_OF_SCOPE",
  "EDITION_MISMATCH",
  "MIL_NOT_ENABLED",
  "MIL_NOT_IMPLEMENTED",
  "ODIN_UNAVAILABLE",
  "CONSENT_REQUIRED",
  "CONSENT_WITHDRAWN",
  "CONSENT_EXPIRED",
  "SUBJECT_NOT_ENROLLED",
  "SEPARATION_OF_DUTIES",
  "REVIEW_ALREADY_DECIDED",
  "TEMPLATE_MISSING",
  "CAPTURE_REJECTED",
  "UNAUTHENTICATED",
  "SIGN_IN_UNAVAILABLE",
  "FORBIDDEN",
  "NOT_FOUND",
  "DEMO_FIXTURES_DISABLED",
  "SENSITIVE_ATTRIBUTE",
  "BIOMETRIC_PAYLOAD_REFUSED",
  "PERSON_TRACKING_REFUSED",
  "DECISION_INVALID",
  "POLICY_UNAVAILABLE",
  "VALIDATION",
  "RATE_LIMITED",
  "MATCHER_UNAVAILABLE",
] as const;
export type DenialCode = (typeof DENIAL_CODES)[number];

export class EideticError extends Error {
  readonly name = "EideticError";
  /** Set on a refusal that clears with time (RATE_LIMITED). The API sends it as Retry-After. */
  retryAfterSeconds?: number;

  constructor(
    readonly code: DenialCode,
    message: string,
    readonly httpStatus: number,
    readonly matchRan = false,
  ) {
    super(message);
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    // No prototype: a "__proto__" key (own property after JSON.parse) is kept as data. With a plain {} the
    // assignment set the prototype instead, so that key and its contents dropped out of the hash.
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) sorted[key] = sortValue(source[key]);
    }
    return sorted;
  }
  return value;
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Log-field classes follow the public Safe / Unsafe / DoNotLog vocabulary
 * described by Palantir's Apache-2.0 safe-logging projects. This redactor
 * is local code. Those libraries are not dependencies, and biometric fields
 * are DoNotLog: they never enter a log line or the public audit stream.
 */
export type LogSafety = "safe" | "unsafe" | "do_not_log";

const DO_NOT_LOG_KEY =
  /image|template|embedding|vector|biometric|pixel|photo|probe|face|weight|descriptor|gallery/i;
const UNSAFE_KEY = /email|phone|note|address|name|ssn|passport/i;

export function classifyLogField(name: string): LogSafety {
  if (DO_NOT_LOG_KEY.test(name)) return "do_not_log";
  if (UNSAFE_KEY.test(name)) return "unsafe";
  return "safe";
}

export interface TextRedactor {
  redact(text: string): string;
}

export class LocalPatternRedactor implements TextRedactor {
  redact(text: string): string {
    return (
      text
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
        // Payment card numbers: 13 to 19 digits, grouped by spaces or dashes or not, that pass the Luhn check.
        .replace(/\b\d(?:[ -]?\d)*\b/g, redactCardsInDigitRun)
        // IP addresses: dotted IPv4, and IPv6 in full or with "::".
        .replace(/(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\.?\d)/g, "[redacted-ip]")
        .replace(/(?<![0-9A-Za-z:])(?=[0-9a-f:]*\d)(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}))(?![0-9A-Za-z:])/gi, "[redacted-ip]")
        // International numbers: +7 916 123-45-67, +44 (20) 7946 0958.
        .replace(/\+\d{1,3}(?:[\s.-]?(?:\(\d{1,4}\)|\d{1,4})){2,5}\b/g, "[redacted-phone]")
        // US-style numbers, with or without brackets: (202) 555-0147, 202.555.0147, 2025550147.
        .replace(/(?:\b1[-.\s]?)?(?:\(\d{3}\)\s?|\b\d{3}[-.\s]?)\d{3}[-.\s]?\d{4}\b/g, "[redacted-phone]")
        // SSN-shaped ids with dashes, spaces or nothing between the groups.
        .replace(/\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g, "[redacted-id]")
    );
  }
}

/**
 * A run of digit groups ("order 12 4111 1111 1111 1111") can hold a card after other numbers. Each span of whole groups
 * with 13 to 19 digits that passes the Luhn check is redacted; the rest of the run is kept.
 */
function redactCardsInDigitRun(run: string): string {
  const parts = run.split(/([ -])/);
  const groups = parts.filter((_, index) => index % 2 === 0);
  if (groups.join("").length < 13) return run;
  const hidden = new Array<boolean>(groups.length).fill(false);
  for (let start = 0; start < groups.length; start += 1) {
    let digits = "";
    for (let end = start; end < groups.length && digits.length < 19; end += 1) {
      digits += groups[end];
      if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
        for (let index = start; index <= end; index += 1) hidden[index] = true;
        start = end;
        break;
      }
    }
  }
  if (!hidden.includes(true)) return run;
  let out = "";
  for (let index = 0; index < groups.length; index += 1) {
    // The separator before a group is kept unless both sides of it are inside one redacted card.
    if (index > 0 && !(hidden[index - 1] && hidden[index])) out += parts[2 * index - 1];
    if (!hidden[index]) out += groups[index];
    else if (!hidden[index - 1]) out += "[redacted-card]";
  }
  return out;
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

export class PresidioRedactor implements TextRedactor {
  constructor(private readonly client?: (text: string) => string) {}

  redact(text: string): string {
    if (!this.client) {
      throw new EideticError(
        "POLICY_UNAVAILABLE",
        "Presidio is not configured. Local pattern redaction remains the default in this MVP.",
        501,
        false,
      );
    }
    return this.client(text);
  }
}

export interface Actor {
  id: string;
  displayName: string;
  role: Role;
  /** A machine identity (a Keycloak client token), not a person. Machines never record a human review decision. */
  machine?: true;
}

export interface PurposeDefinition {
  code: string;
  title: string;
  description: string;
  edition: Edition;
  legalBases: LegalBasis[];
  datasetIds: string[];
  allowedRoles: Role[];
  active: boolean;
}

export interface SubjectRecord {
  cid: string;
  displayName: string;
  status: "active" | "withdrawn";
  recordAttributes: Record<string, string>;
  enrolledAt: string;
  withdrawnAt: string | null;
}

export interface ConsentGrant {
  id: string;
  cid: string;
  purposeCode: string;
  datasetIds: string[];
  legalBasis: LegalBasis;
  status: "granted" | "withdrawn";
  grantedAt: string;
  withdrawnAt: string | null;
  /** When the subject's consent lapses. Null means it lasts until withdrawn. */
  expiresAt: string | null;
  receiptHash: string;
}

/** A grant counts only while it is granted and not past its expiry. */
export function consentIsLive(consent: Pick<ConsentGrant, "status" | "expiresAt">, at: string): boolean {
  if (consent.status !== "granted") return false;
  if (consent.expiresAt === null) return true;
  // Compared as instants, not as text: "…+03:00" and "…00Z" against "…00.000Z" would otherwise sort wrongly.
  // An expiry that does not parse counts as lapsed, so a bad row fails closed.
  const expires = Date.parse(consent.expiresAt);
  const now = Date.parse(at);
  return Number.isFinite(expires) && Number.isFinite(now) && expires > now;
}

export interface TemplatePointer {
  id: string;
  cid: string;
  storeKey: string;
  quality: number;
  modelName: string;
  modelVersion: string;
  createdAt: string;
  purgedAt: string | null;
}

export interface EvidenceItem {
  kind: "template_similarity" | "record_attribute" | "capture_quality" | "alternative";
  summary: string;
  weight: number;
}

export interface SearchRecord {
  id: string;
  actorId: string;
  purposeCode: string;
  legalBasis: LegalBasis;
  datasetId: string;
  edition: Edition;
  subjectCid: string | null;
  status: "pending_review" | "decided" | "denied";
  denialCode: string | null;
  modelName: string | null;
  modelVersion: string | null;
  createdAt: string;
}

export interface StoredCandidate {
  id: string;
  searchId: string;
  cid: string;
  confidence: number;
  rank: number;
  evidence: EvidenceItem[];
  createdAt: string;
}

export interface ReviewRecord {
  id: string;
  searchId: string;
  status: "pending" | "decided";
  decision: "confirm" | "reject" | "inconclusive" | null;
  selectedCid: string | null;
  notes: string | null;
  reviewerId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface AuditAttestation {
  outcome: "allowed" | "denied" | "recorded";
  matchRan: boolean;
  message: string;
  code?: string;
  purposeCode?: string;
  /** SHA-256 of the canonical JSON of a published purpose, so a changed definition is visible in the log. */
  definitionHash?: string;
  datasetId?: string;
  legalBasis?: string;
  edition?: string;
  subjectCid?: string;
  searchId?: string;
  reviewId?: string;
  decision?: string;
  candidateCount?: number;
  topConfidence?: number;
  model?: string;
  notes?: string;
  sealedStorePurged?: boolean;
  receiptHash?: string;
  /** ODIN review ticket for a MIL personnel check. A hash-shaped id, not a biometric. */
  odinTicket?: string;
  releaseId?: string;
  /** SHA-256 of the canonical JSON of a stored report (bias evaluations), so a later overwrite is visible in the log. */
  reportHash?: string;
  /** SHA-256 of the different report this one replaced under the same release id. */
  replacedReportHash?: string;
}

const ATTESTATION_KEYS = new Set([
  "outcome",
  "matchRan",
  "message",
  "code",
  "purposeCode",
  "definitionHash",
  "datasetId",
  "legalBasis",
  "edition",
  "subjectCid",
  "searchId",
  "reviewId",
  "decision",
  "candidateCount",
  "topConfidence",
  "model",
  "notes",
  "sealedStorePurged",
  "receiptHash",
  "odinTicket",
  "releaseId",
  "reportHash",
  "replacedReportHash",
]);

export function sealAttestation(input: unknown): AuditAttestation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new EideticError(
      "BIOMETRIC_PAYLOAD_REFUSED",
      "Audit payloads must be flat attestations. Biometric values are refused.",
      400,
      false,
    );
  }
  const source = input as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (source[key] === undefined) continue;
    if (classifyLogField(key) === "do_not_log" || !ATTESTATION_KEYS.has(key)) {
      throw new EideticError(
        "BIOMETRIC_PAYLOAD_REFUSED",
        `Audit attestation refused "${key}". The public audit stream stores attestations only. Biometric payloads are DoNotLog.`,
        400,
        false,
      );
    }
    walkAttestationValue(source[key], key);
  }
  if (source.outcome !== "allowed" && source.outcome !== "denied" && source.outcome !== "recorded") {
    throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", "Audit attestation outcome is invalid.", 400, false);
  }
  if (typeof source.matchRan !== "boolean" || typeof source.message !== "string" || source.message.length === 0 || source.message.length > 500) {
    throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", "Audit attestation message is missing or too large.", 400, false);
  }
  const sealed: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) sealed[key] = source[key];
  }
  return sealed as unknown as AuditAttestation;
}

function walkAttestationValue(value: unknown, path: string): void {
  if (value instanceof Uint8Array || (typeof Buffer !== "undefined" && Buffer.isBuffer(value))) {
    throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", `Binary payload refused at ${path}.`, 400, false);
  }
  if (Array.isArray(value)) {
    if (value.length > 8 && value.every((item) => typeof item === "number")) {
      throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", `Numeric vector refused at ${path}.`, 400, false);
    }
    value.forEach((item, index) => walkAttestationValue(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", `Nested object refused at ${path}. Attestations stay flat.`, 400, false);
  }
  if (typeof value === "string") {
    if (value.length > 500 || looksEncoded(value)) {
      throw new EideticError("BIOMETRIC_PAYLOAD_REFUSED", `Oversized or encoded payload refused at ${path}.`, 400, false);
    }
  }
}

/**
 * Base64 or base64url text, whole or split into lines: 180 or more characters in tokens of 40+ characters from those
 * alphabets. Words in a sentence are far shorter, and a SHA-256 hex digest (64) or two still fit.
 */
function looksEncoded(value: string): boolean {
  let encoded = 0;
  for (const token of value.split(/\s+/)) {
    if (token.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(token)) encoded += token.length;
  }
  return encoded >= 180;
}

/** Control characters, line separators, and the bidi overrides and isolates that reorder the text around them. */
const UNSAFE_TEXT_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;

/** What leaves no mark on screen: spaces, zero-width and filler characters, lone accents. */
const INVISIBLE_TEXT_CHARS = /[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{M}\p{C}]/gu;

/** True when text shows something, and shows it in the order it was typed. Joiners and direction marks are kept. */
export function isReadable(text: string): boolean {
  return text.replace(INVISIBLE_TEXT_CHARS, "").length > 0 && !UNSAFE_TEXT_CHARS.test(text);
}

const SENSITIVE_ATTRIBUTE = /ssn|passport|password|secret|tax|national|driver|biometric|face|image|template|embedding/i;

export function assertRecordAttributes(record: Record<string, string> | undefined): Record<string, string> {
  if (!record) return {};
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,32}$/.test(key) || SENSITIVE_ATTRIBUTE.test(key)) {
      throw new EideticError("SENSITIVE_ATTRIBUTE", `Attribute "${key}" is not allowed on an operational record.`, 422, false);
    }
    // One visible line: reviewers read it as evidence. isReadable refuses empty text and line breaks too.
    if (typeof value !== "string" || value.length > 80 || !isReadable(value) || /base64|data:/i.test(value)) {
      throw new EideticError("SENSITIVE_ATTRIBUTE", `Attribute "${key}" has an unsupported value.`, 422, false);
    }
    clean[key] = value;
  }
  return clean;
}

export const CODE_PATTERN = /^[a-z][a-z0-9_]{2,64}$/;
export const OUT_OF_SCOPE_PATTERN = /social|scrape|osint|mass|surveil|stalk|clearance|military|weapon|plate|alpr|camera_net|watchlist|police|law_enforcement|law enforcement|army|targeting|defense|defence|border/i;

/** Cyrillic and Greek letters that look like Latin ones, so "pоlice" with a Cyrillic о cannot slip past the scope check. */
const LOOK_ALIKES: Record<string, string> = {
  а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", ӏ: "l",
  // Latin letters whose stroke or missing dot is part of the letter, so decomposing does not separate it.
  ı: "i", ø: "o", ł: "l", đ: "d",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
};

/**
 * True when text names a use outside civilian and business consent-based work. Accents, invisible characters and
 * look-alike letters are folded away first, so spellings such as "políce" are caught.
 */
export function isOutOfScope(text: string): boolean {
  return OUT_OF_SCOPE_PATTERN.test(foldScopeText(text));
}

/**
 * The text the scope check reads: compatibility-decomposed, lowercase, without accents or invisible characters,
 * look-alike letters folded to Latin. Exported so the OPA bundle, which cannot fold text itself, is handed the same text the embedded check reads.
 */
export function foldScopeText(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/[^\x00-\x7f]/g, (char) => LOOK_ALIKES[char] ?? char);
}
export const CID_PATTERN = /^cid:\/\/infinitum\/[a-z0-9-]{3,80}$/;

export function isDenialCode(value: unknown): value is DenialCode {
  return typeof value === "string" && (DENIAL_CODES as readonly string[]).includes(value);
}

/**
 * At most 500 UTF-16 units. The cut never splits a surrogate pair: half an emoji is a lone surrogate, which
 * JSON.stringify writes as an escape that Postgres refuses in a jsonb column, failing the audit insert.
 */
export function clipMessage(message: string): string {
  if (message.length <= 500) return message;
  const cut = /[\uD800-\uDBFF]/.test(message[496]) ? 496 : 497;
  return `${message.slice(0, cut)}...`;
}

/**
 * Text PostgreSQL cannot store: a lone surrogate (half an emoji) is not Unicode, and NUL is refused by both text and
 * jsonb columns. Either one, written into a record or an audit attestation, failed the request as a 500.
 */
const UNSTORABLE_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** True when a string can be stored as text: well-formed Unicode with no lone surrogate and no NUL. */
export function isStorableText(value: string): boolean {
  return !UNSTORABLE_TEXT.test(value);
}

/** True when every string (and key) in a parsed JSON value is storable text: no lone surrogate and no NUL. */
export function isWellFormedJson(value: unknown): boolean {
  if (typeof value === "string") return isStorableText(value);
  if (Array.isArray(value)) return value.every(isWellFormedJson);
  if (value && typeof value === "object") {
    return Object.entries(value).every(([key, item]) => isStorableText(key) && isWellFormedJson(item));
  }
  return true;
}
