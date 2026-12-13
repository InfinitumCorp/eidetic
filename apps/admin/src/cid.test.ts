// © Infinitum Corporation®. All rights reserved.
//
// The sign-in hook of both desks (admin and reviewer), run without a browser: React's two hooks are replaced by a
// one-component stand-in, and window and document by plain event targets.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const react = vi.hoisted(() => ({
  state: undefined as unknown,
  renders: 0,
  effect: undefined as undefined | (() => () => void),
}));

vi.mock("react", () => ({
  useState: (initial: () => unknown) => {
    react.state = initial();
    const set = (next: unknown) => {
      const value = typeof next === "function" ? (next as (current: unknown) => unknown)(react.state) : next;
      // As in React, handing back the same object does not re-render.
      if (value === react.state) return;
      react.state = value;
      react.renders += 1;
    };
    return [react.state, set];
  },
  useEffect: (effect: () => () => void) => {
    react.effect = effect;
  },
}));

type Desk = typeof import("./cid.js");
type Session = { profile: { cid: string }; token: string | null };

const desks: [string, () => Promise<Desk>][] = [
  ["admin", () => import("./cid.js")],
  ["reviewer", () => import("../../reviewer/src/cid.js")],
];

let signedIn: { cid: string; token: string } | null;
let visibility: "visible" | "hidden";
let page: EventTarget;
let tab: EventTarget;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  react.renders = 0;
  react.effect = undefined;
  signedIn = { cid: "alice", token: "token-1" };
  visibility = "visible";
  page = Object.defineProperty(new EventTarget(), "visibilityState", { get: () => visibility });
  tab = Object.assign(new EventTarget(), {
    setInterval: (run: () => void, ms: number) => setInterval(run, ms),
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
    CumulusID: {
      profile: () => (signedIn ? { cid: signedIn.cid } : null),
      token: () => signedIn?.token ?? null,
    },
  });
  vi.stubGlobal("window", tab);
  vi.stubGlobal("document", page);
  vi.stubEnv("VITE_EIDETIC_DEV_BEARER", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const session = () => react.state as Session;

describe.each(desks)("%s desk sign-in", (_name, load) => {
  async function mount() {
    const desk = await load();
    desk.useCumulusId();
    const unmount = react.effect!();
    react.renders = 0;
    return { desk, unmount };
  }

  it("shows an expired sign-in as signed out on the next timed check, though no event is sent", async () => {
    const { desk } = await mount();
    expect(session()).toEqual({ profile: { cid: "alice" }, token: "token-1" });
    signedIn = null;
    vi.advanceTimersByTime(desk.SESSION_CHECK_MS - 1);
    expect(session().token).toBe("token-1");
    vi.advanceTimersByTime(1);
    expect(session()).toEqual({ profile: null, token: null });
  });

  it("does not re-render while the sign-in is unchanged", async () => {
    const { desk } = await mount();
    vi.advanceTimersByTime(desk.SESSION_CHECK_MS * 3);
    page.dispatchEvent(new Event("visibilitychange"));
    expect(react.renders).toBe(0);
  });

  it("re-reads when the tab comes back into view, not when it is hidden", async () => {
    await mount();
    signedIn = null;
    visibility = "hidden";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(session().token).toBe("token-1");
    visibility = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(session().token).toBeNull();
  });

  it("follows the account bar's cumulus-id event", async () => {
    await mount();
    signedIn = { cid: "bob", token: "token-2" };
    tab.dispatchEvent(new Event("cumulus-id"));
    expect(session()).toEqual({ profile: { cid: "bob" }, token: "token-2" });
  });

  it("stops listening and checking once unmounted", async () => {
    const { desk, unmount } = await mount();
    unmount();
    signedIn = null;
    tab.dispatchEvent(new Event("cumulus-id"));
    page.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(desk.SESSION_CHECK_MS);
    expect(session().token).toBe("token-1");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the local dev bearer in development", async () => {
    vi.stubEnv("VITE_EIDETIC_DEV_BEARER", "dev-local");
    signedIn = null;
    const { desk } = await mount();
    expect(desk.cidToken()).toBe("dev-local");
    expect(session().token).toBe("dev-local");
  });

  it("ignores the local dev bearer in a production build", async () => {
    vi.stubEnv("VITE_EIDETIC_DEV_BEARER", "dev-local");
    vi.stubEnv("DEV", false);
    signedIn = null;
    const { desk } = await mount();
    expect(desk.cidToken()).toBeNull();
    expect(session()).toEqual({ profile: null, token: null });
  });
});
