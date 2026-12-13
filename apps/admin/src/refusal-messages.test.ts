/**
 * The desks show the API's refusal text and translate it by exact match, so every fixed refusal message needs a catalog
 * entry with that exact English text. The string extractor cuts "<id>" style text short, which leaves such a message in
 * English. Messages built at run time are not covered here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url);

/** `new EideticError("CODE", "…")`, `deny("CODE", "…")` and `allow(actor, [roles], "…")` with a literal message. */
const PATTERNS = [
  /new EideticError\(\s*"[A-Z_]+",\s*("(?:[^"\\]|\\.)*")/g,
  /\bdeny\(\s*"[A-Z_]+",\s*("(?:[^"\\]|\\.)*")/g,
  /\ballow\([^;]*?\],\s*("(?:[^"\\]|\\.)*")/g,
];

function sourceFiles(directory: URL): URL[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist") return [];
    if (entry.isDirectory()) return sourceFiles(new URL(`${entry.name}/`, directory));
    return /\.(ts|mjs)$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name) ? [new URL(entry.name, directory)] : [];
  });
}

function refusalMessages(): string[] {
  const messages = new Set<string>();
  for (const file of [...sourceFiles(new URL("apps/api/src/", ROOT)), ...sourceFiles(new URL("packages/", ROOT))]) {
    const source = readFileSync(file, "utf8");
    for (const pattern of PATTERNS) {
      for (const match of source.matchAll(pattern)) messages.add(JSON.parse(match[1]!) as string);
    }
  }
  return [...messages];
}

describe.each(["admin", "reviewer"])("%s desk refusal messages", (desk) => {
  const english = JSON.parse(readFileSync(new URL(`apps/${desk}/src/i18n/locales/en.json`, ROOT), "utf8")) as Record<
    string,
    string
  >;

  it("has a catalog entry for every fixed API refusal", () => {
    const messages = refusalMessages();
    expect(messages.length).toBeGreaterThan(50);
    expect(messages.filter((message) => !(message in english))).toEqual([]);
  });
});
