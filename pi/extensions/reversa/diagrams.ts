// Port of `npx reversa export-diagrams`: renders every Mermaid block found in
// the output folder's Markdown files to SVG or PNG with @mermaid-js/mermaid-cli.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { toPosix } from "./paths.ts";

const MMDC_TIMEOUT_MS = 60_000;

interface Mmdc {
	command: string;
	prefixArgs: string[];
	shell: boolean;
}

export interface ExportOptions {
	format: "svg" | "png";
	output?: string;
}

export interface ExportResult {
	found: number;
	exported: string[];
	failed: { name: string; error: string }[];
	outputDir: string;
}

export function parseExportArgs(args: string): ExportOptions {
	const tokens = args.split(/\s+/).filter(Boolean);
	const value = (key: string) => {
		const i = tokens.findIndex((t) => t === `--${key}` || t.startsWith(`--${key}=`));
		if (i === -1) return undefined;
		const token = tokens[i];
		return token.includes("=") ? token.slice(token.indexOf("=") + 1) : tokens[i + 1];
	};
	const format = value("format") ?? "svg";
	if (format !== "svg" && format !== "png") throw new Error(`Formato inválido: "${format}". Use --format=svg ou --format=png.`);
	return { format, output: value("output") };
}

export function findMmdc(cwd: string): Mmdc | undefined {
	const localJs = join(cwd, "node_modules", "@mermaid-js", "mermaid-cli", "src", "cli.js");
	if (existsSync(localJs)) return { command: process.execPath, prefixArgs: [localJs], shell: false };
	const localBin = join(cwd, "node_modules", ".bin", "mmdc");
	if (process.platform === "win32" && existsSync(`${localBin}.cmd`)) return { command: `${localBin}.cmd`, prefixArgs: [], shell: true };
	if (existsSync(localBin)) return { command: localBin, prefixArgs: [], shell: false };
	try {
		const finder = process.platform === "win32" ? "where" : "which";
		const out = execFileSync(finder, ["mmdc"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split(/\r?\n/)[0];
		if (out && existsSync(out)) return { command: out, prefixArgs: [], shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(out) };
	} catch {
		/* not found */
	}
	return undefined;
}

export function resolveOutputDir(projectRoot: string, customOutput: string): string {
	if (/[\n\r\0]/.test(customOutput)) throw new Error("--output inválido: contém caracteres de controle.");
	const target = isAbsolute(customOutput) ? resolve(customOutput) : resolve(projectRoot, customOutput);
	const rel = relative(projectRoot, target);
	if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`--output inválido: o caminho precisa ficar dentro do projeto (${target}).`);
	return target;
}

function findMdFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) results.push(...findMdFiles(full));
		else if (entry.endsWith(".md")) results.push(full);
	}
	return results;
}

export function extractMermaidBlocks(content: string): string[] {
	const blocks: string[] = [];
	for (const match of content.replace(/\r\n/g, "\n").matchAll(/```mermaid\n([\s\S]*?)```/g)) blocks.push(match[1].trim());
	return blocks;
}

export function exportDiagrams(projectRoot: string, sddPath: string, mmdc: Mmdc, opts: ExportOptions): ExportResult {
	const outputDir = opts.output ? resolveOutputDir(projectRoot, opts.output) : join(sddPath, "diagrams");
	mkdirSync(outputDir, { recursive: true });
	const blocks: { diagram: string; source: string; index: number }[] = [];
	for (const file of findMdFiles(sddPath)) {
		const found = extractMermaidBlocks(readFileSync(file, "utf8"));
		const source = toPosix(relative(sddPath, file));
		found.forEach((diagram, index) => blocks.push({ diagram, source, index }));
	}
	const result: ExportResult = { found: blocks.length, exported: [], failed: [], outputDir };
	for (const { diagram, source, index } of blocks) {
		const baseName = source.replace(/\.md$/, "").replace(/\//g, "-").replace(/[^a-zA-Z0-9-_]/g, "_");
		const suffix = blocks.filter((b) => b.source === source).length > 1 ? `-${index + 1}` : "";
		const outName = `${baseName}${suffix}.${opts.format}`;
		const tmpFile = join(tmpdir(), `reversa-${Date.now()}-${index}.mmd`);
		try {
			writeFileSync(tmpFile, diagram, "utf8");
			execFileSync(mmdc.command, [...mmdc.prefixArgs, "-i", tmpFile, "-o", join(outputDir, outName)], {
				stdio: "pipe",
				shell: mmdc.shell,
				timeout: MMDC_TIMEOUT_MS,
				cwd: projectRoot,
				windowsHide: true,
			});
			result.exported.push(outName);
		} catch (err) {
			const e = err as { stderr?: Buffer; message?: string };
			result.failed.push({ name: outName, error: e.stderr?.toString().split("\n")[0] || e.message || String(err) });
		} finally {
			try {
				unlinkSync(tmpFile);
			} catch {
				/* ignore */
			}
		}
	}
	return result;
}
