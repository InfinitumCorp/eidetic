// © Infinitum Corporation®. All rights reserved.

/** Shown when a request gets no answer at all, in place of the browser's own untranslated "Failed to fetch". */
export const UNREACHABLE = "The server could not be reached. Check your connection.";

/**
 * `fetch`, with a failure to reach the server reported as a desk message. It carries status 503 because it says nothing
 * about who is signed in: a dropped connection must not sign the person out. A request that got no answer may still
 * have arrived, so the message does not say whether anything happened.
 */
export async function reach(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch {
    const error = new Error(UNREACHABLE) as Error & { status?: number };
    error.status = 503;
    throw error;
  }
}

/** The message of a caught value. Anything thrown may be a non-Error, and `.message` of one is undefined, which would clear the desk's error line instead of showing it. */
export function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
