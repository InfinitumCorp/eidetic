export declare class GoogleAiError extends Error {
  readonly status: number;
  readonly kind: string;
  constructor(message: string, status: number, kind?: string);
}
export declare function rankModels(models: unknown): { smart: string[]; fast: string[] };
export declare function geminiKey(env?: Record<string, string | undefined>): string;
export interface GoogleAi {
  available(): boolean;
  models(tier?: "smart" | "fast", o?: { signal?: AbortSignal }): Promise<string[]>;
  chat(body: Record<string, unknown>, o?: { tier?: "smart" | "fast"; signal?: AbortSignal }): Promise<any>;
}
export interface GoogleAiOptions { apiKey?: string; fetch?: typeof fetch; env?: Record<string, string | undefined>; timeoutMs?: number; now?: () => number }
export declare function createGoogleAi(o: GoogleAiOptions): GoogleAi;
export declare function googleAiFromEnv(env?: Record<string, string | undefined>, o?: Omit<GoogleAiOptions, "apiKey">): GoogleAi | null;
export declare function googleFirstChat(
  google: GoogleAi | null,
  fallback: ((m: unknown[], o?: { signal?: AbortSignal }) => Promise<string>) | null,
  o?: { tier?: "smart" | "fast"; temperature?: number; maxTokens?: number },
): ((m: unknown[], o?: { signal?: AbortSignal }) => Promise<string>) | null;
export declare function stripThought(text: string): string;
export declare function stripThoughtStream(res: Response): Response;
