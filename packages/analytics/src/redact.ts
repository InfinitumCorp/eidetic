// © Infinitum Corporation®. All rights reserved.

/**
 * Strip anything that could identify a person, case, image, or match
 * from an Amplitude event. Page views keep only a static desk name.
 */
const URL_OR_PAGE_KEY = /url|path|location|query|referrer|href|domain|search|title/i;
const SENSITIVE_KEY =
  /face|image|photo|picture|match|identit|subject|candidat|biometric|template|embedding|email|phone|ssn|name|user_?id|actor|token|review_?id|session_token|display_name/i;

/** The only event properties kept besides page_name and app. */
const ALLOWED_PROPERTY = new Set(["language", "[Amplitude] Page Counter"]);
const TOP_LEVEL_DROPPED = [
  "ip",
  "groups",
  "group_properties",
  "groupProperties",
  "city",
  "region",
  "country",
  "dma",
  "location_lat",
  "location_lng",
  "adid",
  "idfa",
  "idfv",
  "android_id",
];

function clearRecord(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
}

export function redactEideticEvent<T>(event: T, pageName: string): T {
  const e = event as T & {
    user_id?: unknown;
    userId?: unknown;
    user_properties?: unknown;
    userProperties?: unknown;
    event_properties?: Record<string, unknown>;
    eventProperties?: Record<string, unknown>;
  };
  delete e.user_id;
  delete e.userId;
  clearRecord(e.user_properties);
  clearRecord(e.userProperties);

  // Top-level fields that could carry an address, a place or a group: the SDK leaves most unset, but none may leave.
  const top = e as unknown as Record<string, unknown>;
  for (const key of TOP_LEVEL_DROPPED) delete top[key];

  // Allowlist, not only a blocklist: only page views and sessions are tracked, and they need nothing but the
  // desk name. A property under an unexpected key could carry an email or a case number in its value.
  const source = e.event_properties ?? e.eventProperties ?? {};
  const props: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (URL_OR_PAGE_KEY.test(key) || SENSITIVE_KEY.test(key)) continue;
    if (!ALLOWED_PROPERTY.has(key)) continue;
    props[key] = value;
  }
  props.page_name = pageName;
  props.app = "eidetic";
  e.event_properties = props;
  e.eventProperties = props;
  return event;
}
