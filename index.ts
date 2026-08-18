/**
 * Tavily web search for pi.
 *
 * Registers two tools that behave like built-ins:
 *   - web_search  -> Tavily /search  (ranked results + optional generated answer)
 *   - web_extract -> Tavily /extract (full page content as markdown/text)
 *
 * Plus a /tavily command for key management and defaults.
 *
 * Config: TAVILY_API_KEY env var, or ~/.pi/agent/tavily.json (see README.md).
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	BUILTIN_DEFAULTS,
	CONFIG_PATH,
	clearCache,
	hostOf,
	loadConfig,
	resolveConfig,
	saveConfig,
	type TavilyDefaults,
	type TavilyExtractResponse,
	type TavilySearchResponse,
	tavilyRequest,
} from "./tavily.ts";

/** Per-result cap for raw page content, so one huge page cannot eat the context. */
const RAW_CONTENT_MAX_BYTES = 20_000;

const SearchParams = Type.Object({
	query: Type.String({ description: "Search query. Natural language works better than keyword soup." }),
	max_results: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 20, description: "Number of results to return (1-20)." }),
	),
	search_depth: Type.Optional(
		StringEnum(["basic", "advanced"] as const, {
			description: "'advanced' costs more credits but retrieves more relevant content per result.",
		}),
	),
	topic: Type.Optional(
		StringEnum(["general", "news", "finance"] as const, {
			description: "Search category. Use 'news' for current events, 'finance' for markets.",
		}),
	),
	time_range: Type.Optional(
		StringEnum(["day", "week", "month", "year"] as const, {
			description: "Restrict results to content published within this period.",
		}),
	),
	include_domains: Type.Optional(
		Type.Array(Type.String(), { description: "Only return results from these domains." }),
	),
	exclude_domains: Type.Optional(Type.Array(Type.String(), { description: "Never return results from these domains." })),
	include_answer: Type.Optional(
		Type.Boolean({ description: "Include a short generated answer synthesized from the results." }),
	),
	include_raw_content: Type.Optional(
		Type.Boolean({
			description: `Include full page text per result (truncated to ${formatSize(RAW_CONTENT_MAX_BYTES)} each). Expensive - prefer web_extract on the URLs you actually need.`,
		}),
	),
});

const ExtractParams = Type.Object({
	urls: Type.Array(Type.String(), {
		minItems: 1,
		maxItems: 20,
		description: "URLs to fetch and convert to clean text (1-20).",
	}),
	query: Type.Optional(
		Type.String({ description: "Optional focus query; the most relevant chunks of each page are kept first." }),
	),
	extract_depth: Type.Optional(
		StringEnum(["basic", "advanced"] as const, {
			description: "'advanced' handles JS-heavy pages and tables better, at higher credit cost.",
		}),
	),
	format: Type.Optional(
		StringEnum(["markdown", "text"] as const, { description: "Output format. Default markdown." }),
	),
});

interface SearchDetailsResult {
	title: string;
	url: string;
	host: string;
	score?: number;
	published?: string;
	snippet: string;
}

interface SearchDetails {
	query: string;
	topic: string;
	depth: string;
	answer?: string;
	results: SearchDetailsResult[];
	responseTime?: number;
	cached: boolean;
	truncated: boolean;
	fullOutputPath?: string;
}

interface ExtractDetails {
	requested: number;
	ok: Array<{ url: string; host: string; bytes: number }>;
	failed: Array<{ url: string; host: string; error: string }>;
	responseTime?: number;
	cached: boolean;
	truncated: boolean;
	fullOutputPath?: string;
}

function clip(text: string, maxBytes: number): { text: string; clipped: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return { text, clipped: false };
	return { text: `${buf.subarray(0, maxBytes).toString("utf8")}\n[...truncated]`, clipped: true };
}

/** Write the untruncated output somewhere the agent can read it with the `read` tool. */
async function spillToTempFile(prefix: string, content: string): Promise<string | undefined> {
	try {
		const dir = await mkdtemp(join(tmpdir(), `pi-${prefix}-`));
		const file = join(dir, `${prefix}.md`);
		await writeFile(file, content, "utf8");
		return file;
	} catch {
		return undefined;
	}
}

/**
 * Apply pi's standard tool-output limits, spilling the full text to a temp file
 * and telling the model where to find it.
 */
async function limitOutput(
	prefix: string,
	text: string,
): Promise<{ text: string; truncated: boolean; fullOutputPath?: string }> {
	const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!truncation.truncated) return { text: truncation.content, truncated: false };

	const fullOutputPath = await spillToTempFile(prefix, text);
	let out = truncation.content;
	out += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
	out += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
	out += fullOutputPath ? ` Full output saved to: ${fullOutputPath}]` : "]";
	return { text: out, truncated: true, fullOutputPath };
}

export default function (pi: ExtensionAPI) {
	/* ---------------------------------------------------------------- *
	 * web_search
	 * ---------------------------------------------------------------- */

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web via Tavily and return ranked results with extracted content, " +
			"optionally with a synthesized answer. Use it for anything time-sensitive, for facts " +
			"outside the repository, for library/API documentation, error messages, releases and " +
			"changelogs. Returns title, URL, publish date and a relevant content excerpt per result. " +
			`Output is truncated to ${DEFAULT_MAX_LINES} lines / ${formatSize(DEFAULT_MAX_BYTES)}; ` +
			"the full text is written to a temp file when that happens. " +
			"Follow up with web_extract on a URL when you need the whole page.",
		promptSnippet: "Search the web (Tavily) for current information, docs, and sources",
		promptGuidelines: [
			"Use web_search instead of guessing whenever a question depends on current facts, external documentation, or anything past your training cutoff.",
			"Keep web_search queries specific and cite the URLs you relied on; use web_extract to read a promising result in full before drawing conclusions.",
		],
		parameters: SearchParams,

		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const config = await resolveConfig();
			const defaults = config.defaults;

			onUpdate?.({
				content: [{ type: "text", text: `Searching: ${params.query}` }],
				details: {
					query: params.query,
					topic: params.topic ?? defaults.topic,
					depth: params.search_depth ?? defaults.searchDepth,
					results: [],
					cached: false,
					truncated: false,
				} satisfies SearchDetails,
			});

			const body: Record<string, unknown> = {
				query: params.query,
				max_results: params.max_results ?? defaults.maxResults,
				search_depth: params.search_depth ?? defaults.searchDepth,
				topic: params.topic ?? defaults.topic,
				include_answer: params.include_answer ?? defaults.includeAnswer,
			};
			if (params.time_range) body.time_range = params.time_range;
			if (params.include_domains?.length) body.include_domains = params.include_domains;
			if (params.exclude_domains?.length) body.exclude_domains = params.exclude_domains;
			if (params.include_raw_content) body.include_raw_content = "markdown";

			const [response, cached] = await tavilyRequest<TavilySearchResponse>("/search", body, { config, signal });
			const results = response.results ?? [];

			const details: SearchDetails = {
				query: params.query,
				topic: String(body.topic),
				depth: String(body.search_depth),
				answer: response.answer,
				results: results.map((r) => ({
					title: r.title?.trim() || hostOf(r.url),
					url: r.url,
					host: hostOf(r.url),
					score: r.score,
					published: r.published_date,
					snippet: (r.content ?? "").replace(/\s+/g, " ").trim(),
				})),
				responseTime: response.response_time,
				cached,
				truncated: false,
			};

			if (results.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No results for "${params.query}". Try broader wording, drop domain filters, or widen time_range.`,
						},
					],
					details,
				};
			}

			const lines: string[] = [`Query: ${params.query}`];
			if (response.answer) lines.push("", `Answer (Tavily-generated, verify before relying on it):`, response.answer);
			lines.push("", `${results.length} result(s):`);

			for (const [i, r] of results.entries()) {
				const title = r.title?.trim() || hostOf(r.url);
				lines.push("", `## ${i + 1}. ${title}`);
				lines.push(`URL: ${r.url}`);
				if (r.published_date) lines.push(`Published: ${r.published_date}`);
				if (typeof r.score === "number") lines.push(`Score: ${r.score.toFixed(3)}`);
				if (r.content?.trim()) lines.push("", r.content.trim());
				if (r.raw_content) {
					const { text, clipped } = clip(r.raw_content, RAW_CONTENT_MAX_BYTES);
					lines.push("", "Page content:", text);
					if (clipped) lines.push(`[Raw content clipped at ${formatSize(RAW_CONTENT_MAX_BYTES)}; use web_extract for more]`);
				}
			}

			const limited = await limitOutput("web-search", lines.join("\n"));
			details.truncated = limited.truncated;
			details.fullOutputPath = limited.fullOutputPath;

			return { content: [{ type: "text", text: limited.text }], details };
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			let content = theme.fg("toolTitle", theme.bold("web_search "));
			content += theme.fg("accent", args.query ? `"${args.query}"` : "…");
			const bits: string[] = [];
			if (args.topic && args.topic !== "general") bits.push(args.topic);
			if (args.search_depth) bits.push(args.search_depth);
			if (args.time_range) bits.push(`past ${args.time_range}`);
			if (args.max_results) bits.push(`${args.max_results} results`);
			if (args.include_domains?.length) bits.push(`in ${args.include_domains.join(", ")}`);
			if (bits.length) content += theme.fg("dim", ` (${bits.join(", ")})`);
			text.setText(content);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details as SearchDetails | undefined;

			if (isPartial || !details) {
				text.setText(theme.fg("muted", "searching…"));
				return text;
			}

			if (!details.results.length) {
				text.setText(theme.fg("warning", "no results"));
				return text;
			}

			const meta: string[] = [`${details.results.length} results`];
			if (details.cached) meta.push("cached");
			else if (typeof details.responseTime === "number") meta.push(`${details.responseTime.toFixed(1)}s`);

			let content = theme.fg("success", `✓ ${meta.join(" · ")}`);

			if (details.answer) {
				const answer = expanded ? details.answer : details.answer.replace(/\s+/g, " ").slice(0, 160);
				content += `\n${theme.fg("text", answer)}${!expanded && details.answer.length > 160 ? theme.fg("dim", "…") : ""}`;
			}

			const shown = expanded ? details.results : details.results.slice(0, 5);
			for (const [i, r] of shown.entries()) {
				content += `\n${theme.fg("dim", `${i + 1}.`)} ${theme.fg("mdLink", r.title)} ${theme.fg("muted", r.host)}`;
				if (expanded) {
					content += `\n   ${theme.fg("mdLinkUrl", r.url)}`;
					if (r.published) content += ` ${theme.fg("dim", r.published)}`;
					if (r.snippet) content += `\n   ${theme.fg("toolOutput", r.snippet.slice(0, 300))}`;
				}
			}
			if (!expanded && details.results.length > shown.length) {
				content += `\n${theme.fg("dim", `… ${details.results.length - shown.length} more`)}`;
			}
			if (details.truncated && details.fullOutputPath) {
				content += `\n${theme.fg("dim", `full output: ${details.fullOutputPath}`)}`;
			}

			text.setText(content);
			return text;
		},
	});

	/* ---------------------------------------------------------------- *
	 * web_extract
	 * ---------------------------------------------------------------- */

	pi.registerTool({
		name: "web_extract",
		label: "Web Extract",
		description:
			"Fetch one or more URLs via Tavily and return the readable page content as markdown or " +
			"plain text (boilerplate stripped). Use it after web_search to read a source in full, or " +
			"directly when the user gives you a URL. " +
			`Each page is clipped to ${formatSize(RAW_CONTENT_MAX_BYTES)} and the combined output to ` +
			`${DEFAULT_MAX_LINES} lines / ${formatSize(DEFAULT_MAX_BYTES)}, with the full text written to a temp file.`,
		promptSnippet: "Fetch and read the content of specific web pages (Tavily)",
		promptGuidelines: [
			"Use web_extract to read a page before quoting or summarizing it, rather than relying on a web_search snippet alone.",
		],
		parameters: ExtractParams,

		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const config = await resolveConfig();
			const urls = params.urls.map((u) => u.trim().replace(/^@/, "")).filter(Boolean);
			if (!urls.length) throw new Error("No URLs given");

			onUpdate?.({
				content: [{ type: "text", text: `Fetching ${urls.length} URL(s)` }],
				details: { requested: urls.length, ok: [], failed: [], cached: false, truncated: false } satisfies ExtractDetails,
			});

			const body: Record<string, unknown> = {
				urls,
				extract_depth: params.extract_depth ?? config.defaults.extractDepth,
				format: params.format ?? "markdown",
			};
			if (params.query) body.query = params.query;

			const [response, cached] = await tavilyRequest<TavilyExtractResponse>("/extract", body, { config, signal });
			const results = response.results ?? [];
			const failed = response.failed_results ?? [];

			const details: ExtractDetails = {
				requested: urls.length,
				ok: results.map((r) => ({
					url: r.url,
					host: hostOf(r.url),
					bytes: Buffer.byteLength(r.raw_content ?? "", "utf8"),
				})),
				failed: failed.map((f) => ({ url: f.url, host: hostOf(f.url), error: f.error ?? "unknown error" })),
				responseTime: response.response_time,
				cached,
				truncated: false,
			};

			if (!results.length) {
				const reasons = failed.map((f) => `${f.url}: ${f.error ?? "unknown error"}`).join("\n");
				throw new Error(`Tavily could not extract any of the URLs.\n${reasons || urls.join("\n")}`);
			}

			const lines: string[] = [];
			for (const r of results) {
				lines.push(`## ${r.url}`, "");
				const { text, clipped } = clip((r.raw_content ?? "").trim(), RAW_CONTENT_MAX_BYTES);
				lines.push(text || "[empty page]");
				if (clipped) lines.push(`[Page clipped at ${formatSize(RAW_CONTENT_MAX_BYTES)}]`);
				lines.push("");
			}
			if (failed.length) {
				lines.push("## Failed URLs", "");
				for (const f of failed) lines.push(`- ${f.url}: ${f.error ?? "unknown error"}`);
			}

			const limited = await limitOutput("web-extract", lines.join("\n"));
			details.truncated = limited.truncated;
			details.fullOutputPath = limited.fullOutputPath;

			return { content: [{ type: "text", text: limited.text }], details };
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const urls = args.urls ?? [];
			let content = theme.fg("toolTitle", theme.bold("web_extract "));
			content += theme.fg("accent", urls.length <= 1 ? (urls[0] ?? "…") : `${urls.length} URLs`);
			if (args.extract_depth === "advanced") content += theme.fg("dim", " (advanced)");
			text.setText(content);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const details = result.details as ExtractDetails | undefined;

			if (isPartial || !details) {
				text.setText(theme.fg("muted", "fetching…"));
				return text;
			}

			const meta: string[] = [`${details.ok.length}/${details.requested} pages`];
			if (details.cached) meta.push("cached");
			else if (typeof details.responseTime === "number") meta.push(`${details.responseTime.toFixed(1)}s`);

			let content = theme.fg(details.failed.length ? "warning" : "success", `✓ ${meta.join(" · ")}`);
			const shown = expanded ? details.ok : details.ok.slice(0, 5);
			for (const page of shown) {
				content += `\n${theme.fg("mdLink", expanded ? page.url : page.host)} ${theme.fg("dim", formatSize(page.bytes))}`;
			}
			if (!expanded && details.ok.length > shown.length) {
				content += `\n${theme.fg("dim", `… ${details.ok.length - shown.length} more`)}`;
			}
			for (const f of details.failed) {
				content += `\n${theme.fg("error", `✗ ${f.host}`)} ${theme.fg("dim", f.error)}`;
			}
			if (details.truncated && details.fullOutputPath) {
				content += `\n${theme.fg("dim", `full output: ${details.fullOutputPath}`)}`;
			}

			text.setText(content);
			return text;
		},
	});

	/* ---------------------------------------------------------------- *
	 * /tavily command
	 * ---------------------------------------------------------------- */

	const USAGE = [
		"/tavily                     show status",
		"/tavily key [tvly-...]      store an API key (prompts when omitted)",
		"/tavily key clear           remove the stored key",
		"/tavily set <name> <value>  defaults: maxResults, searchDepth, topic, includeAnswer, extractDepth, cacheTtlSeconds",
		"/tavily reset               restore built-in defaults",
		"/tavily cache clear         drop cached responses",
	].join("\n");

	async function showStatus(ctx: ExtensionCommandContext) {
		const config = await resolveConfig();
		const d = config.defaults;
		const key = config.apiKey
			? `configured (${config.apiKeySource}, ${config.apiKey.slice(0, 8)}…)`
			: "MISSING — run /tavily key <tvly-...>";
		ctx.ui.notify(
			[
				`Tavily: ${key}`,
				`endpoint: ${config.baseUrl}`,
				`defaults: maxResults=${d.maxResults} searchDepth=${d.searchDepth} topic=${d.topic} includeAnswer=${d.includeAnswer} extractDepth=${d.extractDepth} cacheTtlSeconds=${d.cacheTtlSeconds}`,
				`config file: ${CONFIG_PATH}`,
			].join("\n"),
			config.apiKey ? "info" : "warning",
		);
	}

	async function setDefault(ctx: ExtensionCommandContext, name: string, rawValue: string) {
		const config = await loadConfig();
		const defaults: Partial<TavilyDefaults> = { ...(config.defaults ?? {}) };
		const value = rawValue.trim();

		switch (name) {
			case "maxResults": {
				const n = Number.parseInt(value, 10);
				if (!Number.isFinite(n) || n < 1 || n > 20) return ctx.ui.notify("maxResults must be 1-20", "error");
				defaults.maxResults = n;
				break;
			}
			case "cacheTtlSeconds": {
				const n = Number.parseInt(value, 10);
				if (!Number.isFinite(n) || n < 0) return ctx.ui.notify("cacheTtlSeconds must be >= 0", "error");
				defaults.cacheTtlSeconds = n;
				break;
			}
			case "searchDepth":
			case "extractDepth": {
				if (value !== "basic" && value !== "advanced") return ctx.ui.notify(`${name} must be basic|advanced`, "error");
				defaults[name] = value;
				break;
			}
			case "topic": {
				if (value !== "general" && value !== "news" && value !== "finance") {
					return ctx.ui.notify("topic must be general|news|finance", "error");
				}
				defaults.topic = value;
				break;
			}
			case "includeAnswer": {
				if (value !== "true" && value !== "false") return ctx.ui.notify("includeAnswer must be true|false", "error");
				defaults.includeAnswer = value === "true";
				break;
			}
			default:
				return ctx.ui.notify(`Unknown default "${name}".\n${USAGE}`, "error");
		}

		await saveConfig({ ...config, defaults });
		ctx.ui.notify(`Tavily ${name} = ${value}`, "info");
	}

	pi.registerCommand("tavily", {
		description: "Configure Tavily web search (key, defaults, cache)",
		getArgumentCompletions(prefix) {
			const subs = ["key", "set", "reset", "cache", "status"];
			const matches = subs.filter((s) => s.startsWith(prefix.trim()));
			return matches.length ? matches.map((s) => ({ value: s, label: s })) : null;
		},
		handler: async (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);

			if (!sub || sub === "status") return showStatus(ctx);

			if (sub === "key") {
				const arg = rest.join(" ").trim();
				if (arg === "clear") {
					const config = await loadConfig();
					delete config.apiKey;
					await saveConfig(config);
					ctx.ui.notify(`Removed the stored Tavily key from ${CONFIG_PATH}`, "info");
					return;
				}
				const key = arg || (await ctx.ui.input("Tavily API key", "tvly-..."))?.trim();
				if (!key) return ctx.ui.notify("Cancelled", "info");
				if (!key.startsWith("tvly-")) {
					const ok = await ctx.ui.confirm("Unusual key", "Tavily keys normally start with 'tvly-'. Save anyway?");
					if (!ok) return;
				}
				const config = await loadConfig();
				await saveConfig({ ...config, apiKey: key });
				const envKey = process.env.TAVILY_API_KEY?.trim();
				ctx.ui.notify(
					`Saved to ${CONFIG_PATH}${envKey ? "\nNote: TAVILY_API_KEY is set and takes precedence." : ""}`,
					"info",
				);
				return;
			}

			if (sub === "set") {
				const [name, ...valueParts] = rest;
				if (!name || !valueParts.length) return ctx.ui.notify(USAGE, "info");
				return setDefault(ctx, name, valueParts.join(" "));
			}

			if (sub === "reset") {
				const config = await loadConfig();
				delete config.defaults;
				await saveConfig(config);
				ctx.ui.notify(
					`Restored built-in defaults (maxResults=${BUILTIN_DEFAULTS.maxResults}, searchDepth=${BUILTIN_DEFAULTS.searchDepth}, topic=${BUILTIN_DEFAULTS.topic})`,
					"info",
				);
				return;
			}

			if (sub === "cache") {
				if (rest[0] !== "clear") return ctx.ui.notify(USAGE, "info");
				ctx.ui.notify(`Cleared ${clearCache()} cached Tavily response(s)`, "info");
				return;
			}

			ctx.ui.notify(USAGE, "info");
		},
	});

	/* One-time nudge if the tools cannot work yet. */
	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		const config = await resolveConfig();
		if (!config.apiKey) ctx.ui.setStatus("tavily", "tavily: no API key");
		else ctx.ui.setStatus("tavily", undefined);
	});
}
