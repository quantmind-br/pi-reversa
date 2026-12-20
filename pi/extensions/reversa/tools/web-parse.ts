// Pure HTML helpers for the web tools (testable without pi).

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/" };

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, code: string) => {
		if (code in ENTITIES) return ENTITIES[code];
		if (code.startsWith("#x")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
		if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
		return whole;
	});
}

function stripTags(html: string): string {
	return decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

// DuckDuckGo wraps result links as //duckduckgo.com/l/?uddg=<encoded target>.
function unwrap(href: string): string {
	const decoded = decodeEntities(href);
	const match = decoded.match(/[?&]uddg=([^&]+)/);
	if (match) return decodeURIComponent(match[1]);
	return decoded.startsWith("//") ? `https:${decoded}` : decoded;
}

export function parseDuckDuckGo(html: string): SearchResult[] {
	const results: SearchResult[] = [];
	const links = [...html.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)];
	for (let i = 0; i < links.length; i++) {
		const [, href, title] = links[i];
		const start = links[i].index ?? 0;
		const end = links[i + 1]?.index ?? html.length;
		const snippet = html.slice(start, end).match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)?.[1] ?? "";
		const url = unwrap(href);
		if (!/^https?:\/\//.test(url) || url.includes("duckduckgo.com/y.js")) continue; // ads
		results.push({ title: stripTags(title), url, snippet: stripTags(snippet) });
	}
	return results;
}

export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "")
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
			.replace(/<li[^>]*>/gi, "- ")
			.replace(/<\/t[dh]>/gi, "\t")
			.replace(/<[^>]+>/g, ""),
	)
		.replace(/[ \t ]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
