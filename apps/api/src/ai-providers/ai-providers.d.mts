export interface ProviderEntry {
  name: string; kind: "openai" | "anthropic" | "gemini"; baseUrl?: string; apiKeyEnv?: string;
  smart: "auto" | string[]; fast: "auto" | string[]; priority: number; headers: Record<string, string>; enabled: boolean;
}
export interface Provider { name: string; priority: number; chat(messages: unknown[], o?: { tier?: "smart" | "fast"; signal?: AbortSignal }): Promise<string> }
export declare class ProviderError extends Error { status: number; coolMs: number }
export declare function validateEntry(raw: unknown): ProviderEntry;
export declare function loadProviderEntries(env?: Record<string, string | undefined>, o?: { readFile?: (p: string, enc: string) => string; warn?: (m: string) => void }): { entries: ProviderEntry[]; warnings: string[] };
export declare function createCustomProvider(e: ProviderEntry, env?: Record<string, string | undefined>, o?: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number }): Provider | null;
export declare function orderProviders<T extends { name: string; priority: number }>(p: T[], env?: Record<string, string | undefined>): T[];
export declare function chainProviders(p: Provider[], o?: { tier?: "smart" | "fast"; warn?: (m: string) => void }): ((m: unknown[], o?: { signal?: AbortSignal }) => Promise<string>) | null;
export declare function customProvidersFromEnv(env: Record<string, string | undefined>, o?: { fetch?: typeof fetch; readFile?: (p: string, enc: string) => string; warn?: (m: string) => void }): Provider[];
