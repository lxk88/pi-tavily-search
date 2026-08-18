/**
 * Tavily API client + config handling for the pi tavily-search extension.
 *
 * No npm dependencies: global fetch and node builtins only.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONFIG_PATH = join(homedir(), ".pi", "agent", "tavily.json");
export const DEFAULT_BASE_URL = "https://api.tavily.com";

export type SearchDepth = "basic" | "advanced";
export type Topic = "general" | "news" | "finance";
export type TimeRange = "day" | "week" | "month" | "year";
export type ExtractFormat = "markdown" | "text";

export interface TavilyDefaults {
	/** Results per search when the model does not specify one. */
	maxResults: number;
	searchDepth: SearchDepth;
	topic: Topic;
	/** Ask Tavily for an LLM-generated answer alongside the results. */
	includeAnswer: boolean;
	extractDepth: SearchDepth;
	/** In-memory response cache lifetime. 0 disables caching. */
	cacheTtlSeconds: number;
}

export const BUILTIN_DEFAULTS: TavilyDefaults = {
	maxResults: 5,
	searchDepth: "basic",
	topic: "general",
	includeAnswer: true,
	extractDepth: "basic",
	cacheTtlSeconds: 600,
};

export interface TavilyConfig {
	apiKey?: string;
	baseUrl?: string;
	defaults?: Partial<TavilyDefaults>;
}

export interface ResolvedConfig {
	apiKey?: string;
	/** Where the key came from, for `/tavily status`. */
	apiKeySource?: "env:TAVILY_API_KEY" | "config";
	baseUrl: string;
	defaults: TavilyDefaults;
}

export async function loadConfig(): Promise<TavilyConfig> {
	try {
		const raw = await readFile(CONFIG_PATH, "utf8");
		const parsed = JSON.parse(raw) as TavilyConfig;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch (err: any) {
		if (err?.code === "ENOENT") return {};
		throw new Error(`Failed to read ${CONFIG_PATH}: ${err?.message ?? err}`);
	}
}

export async function saveConfig(config: TavilyConfig): Promise<void> {
	await mkdir(dirname(CONFIG_PATH), { recursive: true });
	await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export async function resolveConfig(): Promise<ResolvedConfig> {
	const config = await loadConfig();
	const envKey = process.env.TAVILY_API_KEY?.trim();
	const fileKey = config.apiKey?.trim();
	return {
		apiKey: envKey || fileKey || undefined,
		apiKeySource: envKey ? "env:TAVILY_API_KEY" : fileKey ? "config" : undefined,
		baseUrl: (process.env.TAVILY_BASE_URL?.trim() || config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ""),
		defaults: { ...BUILTIN_DEFAULTS, ...(config.defaults ?? {}) },
	};
}

export const MISSING_KEY_MESSAGE =
	"No Tavily API key configured. Set the TAVILY_API_KEY environment variable, " +
	`or run /tavily key <tvly-...> to store it in ${CONFIG_PATH}. ` +
	"Free keys: https://app.tavily.com";

/* ------------------------------------------------------------------ *
 * Response shapes (only the fields this extension consumes)
 * ------------------------------------------------------------------ */

export interface TavilySearchResult {
	title?: string;
	url: string;
	content?: string;
	score?: number;
	raw_content?: string | null;
	published_date?: string;
}

export interface TavilySearchResponse {
	query?: string;
	answer?: string;
	results?: TavilySearchResult[];
	response_time?: number;
	request_id?: string;
}

export interface TavilyExtractResult {
	url: string;
	raw_content?: string;
}

export interface TavilyExtractResponse {
	results?: TavilyExtractResult[];
	failed_results?: Array<{ url: string; error?: string }>;
	response_time?: number;
	request_id?: string;
}

/* ------------------------------------------------------------------ *
 * HTTP
 * ------------------------------------------------------------------ */

interface CacheEntry {
	expiresAt: number;
	value: unknown;
}

/** Process-wide cache so repeated identical queries in one session cost no credits. */
const cache = new Map<string, CacheEntry>();

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function statusHint(status: number, body: string): string {
	switch (status) {
		case 400:
			return `Tavily rejected the request (400). ${body}`;
		case 401:
			return `Tavily rejected the API key (401). Check TAVILY_API_KEY or run /tavily key. ${body}`;
		case 403:
			return `Tavily denied access (403). ${body}`;
		case 429:
			return `Tavily rate limit hit (429), retries exhausted. ${body}`;
		case 432:
			return `Tavily plan limit exceeded (432). ${body}`;
		case 433:
			return `Tavily usage limit exceeded (433). ${body}`;
		default:
			return `Tavily request failed (${status}). ${body}`;
	}
}

async function errorBody(response: Response): Promise<string> {
	try {
		const text = (await response.text()).trim();
		if (!text) return "";
		try {
			const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown };
			const detail = parsed.detail ?? parsed.error;
			if (typeof detail === "string") return detail;
			if (detail) return JSON.stringify(detail);
		} catch {
			/* not JSON: fall through to raw text */
		}
		return text.slice(0, 500);
	} catch {
		return "";
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export interface RequestOptions {
	config: ResolvedConfig;
	signal?: AbortSignal;
	/** Skip the response cache for this call. */
	noCache?: boolean;
}

/** POST a JSON body to a Tavily endpoint. Returns [payload, servedFromCache]. */
export async function tavilyRequest<T>(
	endpoint: "/search" | "/extract",
	body: Record<string, unknown>,
	{ config, signal, noCache }: RequestOptions,
): Promise<[T, boolean]> {
	if (!config.apiKey) throw new Error(MISSING_KEY_MESSAGE);

	const ttl = config.defaults.cacheTtlSeconds * 1000;
	const cacheKey = `${config.baseUrl}${endpoint}:${JSON.stringify(body)}`;
	if (ttl > 0 && !noCache) {
		const hit = cache.get(cacheKey);
		if (hit && hit.expiresAt > Date.now()) return [hit.value as T, true];
		if (hit) cache.delete(cacheKey);
	}

	let lastError: Error | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (signal?.aborted) throw new Error("Aborted");

		let response: Response;
		try {
			response = await fetch(`${config.baseUrl}${endpoint}`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${config.apiKey}`,
				},
				body: JSON.stringify(body),
				signal,
			});
		} catch (err: any) {
			if (signal?.aborted) throw new Error("Aborted");
			lastError = new Error(`Cannot reach Tavily (${config.baseUrl}): ${err?.message ?? err}`);
			if (attempt === 2) throw lastError;
			await sleep(500 * 2 ** attempt, signal);
			continue;
		}

		if (response.ok) {
			const payload = (await response.json()) as T;
			if (ttl > 0) cache.set(cacheKey, { expiresAt: Date.now() + ttl, value: payload });
			return [payload, false];
		}

		const detail = await errorBody(response);
		lastError = new Error(statusHint(response.status, detail));
		if (!RETRYABLE_STATUS.has(response.status) || attempt === 2) throw lastError;
		await sleep(700 * 2 ** attempt, signal);
	}

	throw lastError ?? new Error("Tavily request failed");
}

export function clearCache(): number {
	const size = cache.size;
	cache.clear();
	return size;
}

export function hostOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return url;
	}
}
