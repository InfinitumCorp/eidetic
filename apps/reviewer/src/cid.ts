// © Infinitum Corporation®. All rights reserved.
//
// People sign in to this desk with Cumulus ID. /cumulus-bar.js (the account bar, loaded in
// index.html) runs the OAuth code + PKCE flow against the issuer and keeps the token in this tab. The API checks the
// token at the issuer and maps the Cumulus ID to a role.
//
// Local development only: VITE_EIDETIC_DEV_BEARER=dev-reviewer (with EIDETIC_DEV_BEARER=true on the
// API) skips Cumulus ID. It is ignored in production builds.

import { useEffect, useState } from "react";
import { clearEideticHrvst } from "@eidetic/analytics";

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
  name?: string;
}

interface CumulusIdApi {
  profile(): CidProfile | null;
  token(): string | null;
  signIn(): void;
  create(): void;
  signOut(): void;
}

declare global {
  interface Window {
    CumulusID?: CumulusIdApi;
    /** The account bar (/cumulus-bar.js). setProfile(null) re-renders it from this tab's sign-in. */
    CumulusBar?: CumulusIdApi & { setProfile(profile: CidProfile | null): void };
  }
}

const devBearer: string | null =
  import.meta.env.DEV && import.meta.env.VITE_EIDETIC_DEV_BEARER ? String(import.meta.env.VITE_EIDETIC_DEV_BEARER) : null;

export const cidToken = (): string | null => devBearer ?? window.CumulusID?.token() ?? null;

export const signIn = () => window.CumulusID?.signIn();
export const createCumulusId = () => window.CumulusID?.create();
export const signOut = () => {
  // Desk actions not yet sent to HRVST belong to this operator; never send them under the next sign-in.
  clearEideticHrvst();
  window.CumulusID?.signOut();
};

/** How often the desk re-reads the sign-in. The account bar drops an expired token but sends no event for it. */
export const SESSION_CHECK_MS = 30_000;

/**
 * The signed-in Cumulus ID profile, kept current with the "cumulus-id" window event. The bar sends no event when a
 * token expires, so the hook also re-reads on a timer and when the tab comes back into view: an expired sign-in
 * then shows as signed out instead of every call failing with the old token.
 */
export function useCumulusId(): { profile: CidProfile | null; token: string | null } {
  const read = () => ({
    profile: devBearer ? { cid: devBearer, username: `${devBearer} (local dev)` } : (window.CumulusID?.profile() ?? null),
    token: cidToken(),
  });
  const [state, setState] = useState(read);
  useEffect(() => {
    const update = () => setState(read());
    // Only a changed sign-in re-renders the desk.
    const check = () => {
      const next = read();
      setState((current) => (current.token === next.token && current.profile?.cid === next.profile?.cid ? current : next));
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    window.addEventListener("cumulus-id", update);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, SESSION_CHECK_MS);
    update();
    return () => {
      window.removeEventListener("cumulus-id", update);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, []);
  return state;
}
