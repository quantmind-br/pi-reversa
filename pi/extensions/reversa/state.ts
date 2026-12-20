// Read-only access to a project's .reversa/ state.
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readJsonSafe } from "./paths.ts";

export interface ReversaState {
	version?: string;
	project?: string;
	user_name?: string;
	chat_language?: string;
	doc_language?: string;
	answer_mode?: string;
	doc_level?: string;
	output_folder?: string;
	forward_folder?: string;
	phase?: string | null;
	completed?: string[];
	pending?: string[];
	checkpoints?: Record<string, unknown>;
	engines?: string[];
	agents?: string[];
	created_files?: string[];
	[key: string]: unknown;
}

export interface LegacyConfig {
	version?: number;
	allowLegacyEdits?: unknown;
	allowedPaths?: unknown;
}

export const STATE_REL = ".reversa/state.json";
export const CONFIG_REL = ".reversa/reversa-config.json";

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

// Walks up from cwd to the nearest directory holding .reversa/ (the project root).
export function findProjectRoot(cwd: string): string | undefined {
	let dir = resolve(cwd);
	for (;;) {
		if (isDir(join(dir, ".reversa"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function readState(projectRoot: string): ReversaState | undefined {
	const file = join(projectRoot, STATE_REL);
	if (!existsSync(file)) return undefined;
	try {
		return readJsonSafe<ReversaState>(file);
	} catch {
		return undefined;
	}
}

export function folders(state: ReversaState | undefined): { outputFolder: string; forwardFolder: string } {
	const outputFolder = typeof state?.output_folder === "string" && state.output_folder ? state.output_folder : "_reversa_sdd";
	const forwardFolder = typeof state?.forward_folder === "string" && state.forward_folder ? state.forward_folder : "_reversa_forward";
	return { outputFolder, forwardFolder };
}

export type PolicySummary =
	| { kind: "missing" }
	| { kind: "invalid"; error: string }
	| { kind: "blocked"; value: unknown }
	| { kind: "unrestricted" }
	| { kind: "restricted"; patterns: string[]; ignored: number };

export function readPolicy(projectRoot: string): PolicySummary {
	const file = join(projectRoot, CONFIG_REL);
	if (!existsSync(file)) return { kind: "missing" };
	let config: LegacyConfig;
	try {
		config = readJsonSafe<LegacyConfig>(file);
	} catch (err) {
		return { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
	}
	if (config === null || typeof config !== "object") return { kind: "invalid", error: "not a JSON object" };
	if (config.allowLegacyEdits !== true) return { kind: "blocked", value: config.allowLegacyEdits };
	const raw = Array.isArray(config.allowedPaths) ? config.allowedPaths : [];
	if (raw.length === 0) return { kind: "unrestricted" };
	const patterns = raw.filter(isValidPattern) as string[];
	return { kind: "restricted", patterns, ignored: raw.length - patterns.length };
}

// Patterns that escape the project root are ignored (same rule as the Claude Code hook).
export function isValidPattern(p: unknown): boolean {
	if (typeof p !== "string" || p.length === 0) return false;
	if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
	if (p.split("/").includes("..")) return false;
	return true;
}

export function describePolicy(summary: PolicySummary): string {
	switch (summary.kind) {
		case "missing":
			return `${CONFIG_REL} ausente (equivale a allowLegacyEdits=false)`;
		case "invalid":
			return `${CONFIG_REL} inválido (${summary.error}); falha segura = bloqueado`;
		case "blocked":
			return typeof summary.value === "boolean" || summary.value === undefined
				? `allowLegacyEdits=${String(summary.value ?? false)}`
				: `allowLegacyEdits=${JSON.stringify(summary.value)} (tipo inválido, tratado como false)`;
		case "unrestricted":
			return "allowLegacyEdits=true sem allowedPaths (liberação irrestrita)";
		case "restricted":
			return `allowLegacyEdits=true, allowedPaths=${JSON.stringify(summary.patterns)}${summary.ignored ? ` (${summary.ignored} padrão(ões) inválido(s) ignorado(s))` : ""}`;
	}
}
