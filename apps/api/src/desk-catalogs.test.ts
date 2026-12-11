// © Infinitum Corporation®. All rights reserved.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// scripts/i18n.sh needs an infinitum-nexus checkout, so CI cannot run it. This keeps what it produced honest: every
// language has every English string, keeps its {0} placeholders (plain or plural), and the bundle the desk ships matches the JSON files.
const LANGUAGES = ["ru", "uk", "es", "fr", "de", "pt", "zh", "ar"] as const;
// "{0}" and an ICU plural block "{0, plural, one {...} other {...}}" (see i18n.js) both use argument 0.
const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\d+)(?=[},])/g)].map((m) => m[1]))].sort();

function readLocale(desk: string, lang: string): Record<string, string> {
  const url = new URL(`../../${desk}/src/i18n/locales/${lang}.json`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as Record<string, string>;
}

// The generated bundle has no type declarations, so it is loaded by URL.
async function readBundle(desk: string): Promise<Record<string, Record<string, string>>> {
  const url = new URL(`../../${desk}/src/i18n/catalogs.js`, import.meta.url);
  return ((await import(url.href)) as { default: Record<string, Record<string, string>> }).default;
}
const bundles = { admin: await readBundle("admin"), reviewer: await readBundle("reviewer") };

describe("desk translation catalogs", () => {
  for (const desk of ["admin", "reviewer"] as const) {
    const en = readLocale(desk, "en");
    const catalogs = bundles[desk];

    it(`${desk}: every language translates every English string and keeps its placeholders`, () => {
      for (const lang of LANGUAGES) {
        const locale = readLocale(desk, lang);
        const missing = Object.keys(en).filter((key) => typeof locale[key] !== "string" || locale[key].trim() === "");
        expect(missing, `${desk}/${lang} missing`).toEqual([]);
        const broken = Object.keys(en).filter((key) => placeholders(locale[key]).join() !== placeholders(key).join());
        expect(broken, `${desk}/${lang} placeholders`).toEqual([]);
        // A plural block with no "other" form shows the raw block for counts the language's rules put in "other".
        const noOther = Object.keys(en).filter((key) => /, *plural,/.test(locale[key]) && !/other *\{/.test(locale[key]));
        expect(noOther, `${desk}/${lang} plural without other`).toEqual([]);
      }
    });

    it(`${desk}: the bundled catalogs.js matches the locale files`, () => {
      expect(catalogs.en).toEqual(en);
      for (const lang of LANGUAGES) {
        const locale = readLocale(desk, lang);
        const shipped = catalogs[lang];
        expect(shipped, `${desk}/${lang} bundled`).toBeDefined();
        for (const key of Object.keys(en)) expect(shipped[key], `${desk}/${lang}: ${key}`).toBe(locale[key]);
      }
    });
  }
});
