// © Infinitum Corporation®. All rights reserved.
//
// How both desks (admin and reviewer) report a request that never got an answer.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as admin from "./net.js";
import * as reviewer from "../../reviewer/src/net.js";

const desks: [string, typeof admin][] = [
  ["admin", admin],
  ["reviewer", reviewer],
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(desks)("%s desk requests", (name, desk) => {
  it("hands back the server's reply, whatever its status, and passes the request through", async () => {
    const reply = new Response("{}", { status: 403 });
    const fetched = vi.fn(async () => reply);
    vi.stubGlobal("fetch", fetched);
    const init = { method: "POST", body: "{}" };
    await expect(desk.reach("/v1/searches", init)).resolves.toBe(reply);
    expect(fetched).toHaveBeenCalledWith("/v1/searches", init);
  });

  // Each browser words this differently, and none of them in the desk's language.
  it.each(["Failed to fetch", "NetworkError when attempting to fetch resource.", "Load failed"])(
    "replaces the browser's %j with the desk's own message, marked as temporary",
    async (text) => {
      vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError(text))));
      // 503, so a dropped connection while re-checking a sign-in does not sign the person out.
      await expect(desk.reach("/v1/me")).rejects.toMatchObject({ message: desk.UNREACHABLE, status: 503 });
    },
  );

  it("has that message translated in every language", () => {
    const source = readFileSync(new URL(`../../${name}/src/i18n/catalogs.js`, import.meta.url), "utf8");
    const start = source.indexOf("export default ") + "export default ".length;
    const catalogs = JSON.parse(source.slice(start, source.lastIndexOf(";"))) as Record<string, Record<string, string>>;
    for (const [code, catalog] of Object.entries(catalogs)) {
      expect(catalog[desk.UNREACHABLE], code).toBeTruthy();
      if (code !== "en") expect(catalog[desk.UNREACHABLE], code).not.toBe(desk.UNREACHABLE);
    }
  });
});

describe("errorMessage", () => {
  it("returns the message of an Error and the text of anything else", async () => {
    const { errorMessage } = await import("./net");
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(undefined)).toBe("undefined");
  });
});
