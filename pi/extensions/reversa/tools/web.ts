// reversa_web_search / reversa_web_fetch: the web search and page reading the
// Reversa skills expect from the engine (WebSearch / WebFetch in Claude Code).
// pi has none built in. Search goes to DuckDuckGo's HTML endpoint (no API key);
// fetch reads one URL and returns its text. Turned off by --reversa-no-web.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { htmlToText, parseDuckDuckGo, type SearchResult } from "./web-parse.ts";

export const NO_WEB_FLAG = "reversa-no-web";
const SEARCH_URL = "https://html.duckduckgo.com/html/";
// DuckDuckGo answers bare clients with a bot-check page; browser headers get results.
const BROWSER_HEADERS = {
	"User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.5",
};
const TIMEOUT_MS = 20_000;

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function registerWebTools(pi: ExtensionAPI): void {
	const disabled = () => pi.getFlag(NO_WEB_FLAG) === true;

	pi.registerTool({
		name: "reversa_web_search",
		label: "Reversa: busca na web",
		description:
			"Search the web (DuckDuckGo) and return up to 10 results with title, URL and snippet. pi's equivalent of WebSearch for the Reversa skills that research the web (reversa-pricing-research).",
		promptSnippet: "reversa_web_search: web search (pi's WebSearch) for Reversa research skills",
		promptGuidelines: [
			"Use reversa_web_search as the session's web search tool when a Reversa skill needs one (for example reversa-pricing-research), and count each call against the skill's search limit.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Search query" }),
			maxResults: Type.Optional(Type.Number({ description: "Results to return, 1 to 10 (default 8)" })),
		}),
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_id, input, signal) {
			if (disabled()) throw new Error(`Web search is turned off in this session (--${NO_WEB_FLAG}). Follow the skill's no-search fallback.`);
			const res = await fetch(`${SEARCH_URL}?${new URLSearchParams({ q: input.query })}`, { headers: BROWSER_HEADERS, signal: withTimeout(signal) });
			const html = await res.text();
			if (!res.ok || res.status === 202 || /anomaly-modal|anomaly\.js/.test(html)) {
				throw new Error(`Search blocked or failed (HTTP ${res.status}${res.status === 202 ? ", bot check" : ""}). Record the failure as the skill says (busca_falhou) instead of inventing values.`);
			}
			const limit = Math.min(10, Math.max(1, Math.round(input.maxResults ?? 8)));
			const results: SearchResult[] = parseDuckDuckGo(html).slice(0, limit);
			if (results.length === 0) {
				return { content: [{ type: "text", text: `No results for: ${input.query}` }], details: { query: input.query, results } };
			}
			const text = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n\n");
			return { content: [{ type: "text", text }], details: { query: input.query, results } };
		},
	});

	pi.registerTool({
		name: "reversa_web_fetch",
		label: "Reversa: ler página",
		description:
			"Fetch one http(s) URL and return its readable text (HTML stripped), truncated to 50 KB. pi's equivalent of WebFetch, for opening pages found by reversa_web_search.",
		promptSnippet: "reversa_web_fetch: read a web page as text (pi's WebFetch)",
		promptGuidelines: ["Use reversa_web_fetch only to open URLs that a reversa_web_search call returned, to confirm a number and its date."],
		parameters: Type.Object({ url: Type.String({ description: "http or https URL" }) }),
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_id, input, signal) {
			if (disabled()) throw new Error(`Web access is turned off in this session (--${NO_WEB_FLAG}).`);
			const url = new URL(input.url);
			if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https URLs can be fetched.");
			const res = await fetch(url, { headers: { ...BROWSER_HEADERS, Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" }, signal: withTimeout(signal), redirect: "follow" });
			if (!res.ok) throw new Error(`Fetch failed: HTTP ${res.status}`);
			const type = res.headers.get("content-type") ?? "";
			if (!/text|json|xml|html/.test(type)) throw new Error(`Unsupported content type: ${type || "unknown"}`);
			const raw = await res.text();
			const body = /html/.test(type) ? htmlToText(raw) : raw;
			const truncated = truncateHead(body, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
			const text = `URL: ${res.url}\n\n${truncated.content}${truncated.truncated ? "\n\n[Page truncated to 50 KB / 2000 lines.]" : ""}`;
			return { content: [{ type: "text", text }], details: { url: res.url, contentType: type, truncated: truncated.truncated } };
		},
	});
}
