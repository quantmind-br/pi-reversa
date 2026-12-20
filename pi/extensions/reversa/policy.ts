// Hard enforcement of the legacy-edit policy in .reversa/reversa-config.json.
// Port of templates/hooks/check-legacy-policy.mjs (the Claude Code PreToolUse
// hook) as a pure function, so pi's tool_call gate and the tests share it.
import { isAbsolute, relative, resolve } from "node:path";
import { getWritableFolders } from "../../../lib/installer/policy.js";
import { toPosix } from "./paths.ts";
import { CONFIG_REL, describePolicy, folders, readPolicy, readState } from "./state.ts";

export type Verdict = { allowed: true; reason?: undefined } | { allowed: false; reason: string };

const NO_BYPASS =
	"Não tente contornar este bloqueio por outra ferramenta (bash, script, cópia ou renomeação): a decisão é do usuário.";

// `*` (no `/`), `?` (one char, no `/`), `**` (anything), relative to the root.
export function globToRegex(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "\u0000")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/\u0000/g, ".*");
	return new RegExp(`^${escaped}$`);
}

export function normalizeToolPath(rawPath: string, cwd: string): string {
	const stripped = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
	return isAbsolute(stripped) ? resolve(stripped) : resolve(cwd, stripped);
}

export function reversaFolderNames(projectRoot: string): string[] {
	return getWritableFolders(folders(readState(projectRoot))).map((f: string) => f.replace(/\/$/, ""));
}

// Decides whether the agent may create, modify or delete `absPath`.
export function evaluateWrite(projectRoot: string, absPath: string): Verdict {
	const rel = toPosix(relative(projectRoot, absPath));

	// Outside the project root: outside this policy's jurisdiction.
	if (rel.startsWith("..") || isAbsolute(rel)) return { allowed: true };

	// The config changes only by the user's hand.
	if (rel === CONFIG_REL) {
		return {
			allowed: false,
			reason: `A política do Reversa proíbe o agente de criar ou editar \`${CONFIG_REL}\`. Alterações nesse arquivo são ato exclusivo do usuário. ${NO_BYPASS}`,
		};
	}

	// Reversa's own folders are always writable.
	for (const folder of reversaFolderNames(projectRoot)) {
		if (rel === folder || rel.startsWith(`${folder}/`)) return { allowed: true };
	}

	const howToFree = `Para liberar, o usuário edita \`${CONFIG_REL}\` com {"version": 1, "allowLegacyEdits": true, "allowedPaths": ["<globs desejados>"]}.`;
	const policy = readPolicy(projectRoot);
	const refused = (state: string, fix: string): Verdict => ({
		allowed: false,
		reason: `A política do Reversa proíbe alterar \`${rel}\`. Estado atual: ${state}. ${fix} ${NO_BYPASS}`,
	});

	switch (policy.kind) {
		case "missing":
		case "blocked":
			return refused(describePolicy(policy), howToFree);
		case "invalid":
			return refused(describePolicy(policy), "Peça ao usuário para corrigir o JSON.");
		case "unrestricted":
			return { allowed: true };
		case "restricted": {
			if (policy.patterns.length === 0) {
				return refused(
					"allowLegacyEdits=true, mas todos os padrões de allowedPaths são inválidos (caminho absoluto ou `..`) e foram ignorados",
					`O usuário precisa corrigir os globs em \`${CONFIG_REL}\` (relativos à raiz, com /).`,
				);
			}
			if (policy.patterns.some((p) => globToRegex(p).test(rel))) return { allowed: true };
			return refused(
				`${describePolicy(policy)}, e o caminho não casa com nenhum padrão`,
				`Para liberar, o usuário adiciona o glob correspondente em allowedPaths de \`${CONFIG_REL}\`.`,
			);
		}
	}
}

// Shell commands: best effort. The files a command plainly writes (redirections,
// tee, sed -i, cp/mv/install/ln destinations, rm/touch/mkdir/truncate operands,
// dd of=) are judged like tool writes, following `cd`. What a program or a
// script writes on its own cannot be seen from the command line.

type Token = { text: string; op: boolean };

// Quote-aware: separators and redirections count only outside quotes, so code
// passed to `python -c "..."` or `node -e '...'` is one word, never a command.
function tokenize(command: string): Token[] {
	const tokens: Token[] = [];
	const re = /(\n|;|&&|\|\||\|)|(\d?>>?|<)|"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'<>|;&]|\\.)+)|(&)/g;
	for (const m of command.matchAll(re)) {
		if (m[1] || m[6]) tokens.push({ text: ";", op: true });
		else if (m[2]) tokens.push({ text: m[2], op: true });
		else tokens.push({ text: m[3] ?? m[4] ?? m[5] ?? "", op: false });
	}
	return tokens;
}

function segments(tokens: Token[]): Token[][] {
	const out: Token[][] = [[]];
	for (const t of tokens) {
		if (t.op && t.text === ";") out.push([]);
		else out[out.length - 1].push(t);
	}
	return out.filter((seg) => seg.length > 0);
}

const OPERAND_WRITERS = new Set(["rm", "rmdir", "unlink", "touch", "truncate", "mkdir", "shred"]);
const DEST_WRITERS = new Set(["cp", "install", "ln", "rsync"]);

const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n\s*\2\s*(?=\n|$)/g;

function cleanCommand(command: string): string {
	return command
		.replace(HEREDOC, "<<$2$3") // heredoc bodies are data
		.replace(/\d*[<>]&(\d+|-)/g, " ") // fd duplication: 2>&1, >&2, <&0
		.replace(/&>>?/g, " > ");
}

// The command word of a segment, past sudo/env/VAR=value prefixes.
function commandWord(words: string[]): number {
	let k = 0;
	while (k < words.length && /^(sudo|env|command|nohup|time|[A-Za-z_]\w*=.*)$/.test(words[k])) k++;
	return k;
}

// A script run by an interpreter or in-place editor that names the config and
// shows a write: `python -c "...open(cfg,'w')"`, `sed -i ... cfg`, or a heredoc
// fed to python/node whose body writes it. Only the segment that runs the
// interpreter counts, so `grep -Ei python-version; cat cfg` is a read.
function scriptWritesConfig(command: string): boolean {
	const names = (text: string) => /reversa-config\.json/.test(text);
	for (const m of command.matchAll(HEREDOC)) {
		const head = command.slice(0, m.index).split("\n").pop() ?? "";
		const words = tokenize(head).filter((t) => !t.op).map((t) => t.text);
		const cmd = words[commandWord(words)]?.split("/").pop() ?? "";
		if (REWRITER_CMDS.has(cmd) && names(m[4]) && CONFIG_WRITE_HINT.test(m[4])) return true;
	}
	for (const tokens of segments(tokenize(cleanCommand(command)))) {
		const words = tokens.filter((t) => !t.op).map((t) => t.text);
		const k = commandWord(words);
		const cmd = words[k]?.split("/").pop() ?? "";
		const rest = ` ${words.slice(k + 1).join(" ")}`;
		if (REWRITER_CMDS.has(cmd) && names(rest) && CONFIG_WRITE_HINT.test(rest)) return true;
	}
	return false;
}

export function shellWriteTargets(command: string, cwd: string): string[] {
	const targets: string[] = [];
	let dir = cwd;
	const add = (raw: string | undefined) => {
		if (!raw || /[$`]/.test(raw) || raw === "/dev/null" || raw.startsWith("&") || raw.startsWith("/dev/")) return;
		targets.push(normalizeToolPath(raw, dir));
	};
	const cleaned = cleanCommand(command);
	for (const tokens of segments(tokenize(cleaned))) {
		const isRedirect = (t: Token | undefined) => !!t?.op && /^\d?>>?$/.test(t.text);
		for (let i = 0; i < tokens.length; i++) if (isRedirect(tokens[i]) && !tokens[i + 1]?.op) add(tokens[i + 1]?.text);
		const words = tokens.filter((t, i) => !t.op && !tokens[i - 1]?.op).map((t) => t.text);
		const k = commandWord(words);
		const cmd = words[k]?.split("/").pop();
		const args = words.slice(k + 1);
		const operands = args.filter((a) => !a.startsWith("-"));
		if (!cmd) continue;
		if (cmd === "cd") {
			if (operands[0] && !/[$`~]/.test(operands[0])) dir = normalizeToolPath(operands[0], dir);
		} else if (cmd === "tee") operands.forEach(add);
		else if (OPERAND_WRITERS.has(cmd)) operands.forEach(add);
		else if (cmd === "mv") operands.forEach(add); // sources disappear, destination changes
		else if (DEST_WRITERS.has(cmd)) add(operands[operands.length - 1]);
		else if ((cmd === "sed" || cmd === "perl") && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) {
			const hasScriptFlag = args.some((a) => a === "-e" || a === "-f");
			operands.slice(hasScriptFlag ? 0 : 1).forEach(add);
		} else if (cmd === "dd") args.filter((a) => a.startsWith("of=")).forEach((a) => add(a.slice(3)));
	}
	return targets;
}

// Interpreters and in-place editors that can rewrite a file named in their arguments.
const REWRITER_CMDS = new Set(["python", "python3", "node", "deno", "bun", "perl", "ruby", "php", "jq", "yq", "sponge", "awk", "gawk", "sed"]);

// Signs that a script writes a file: write modes, write calls, in-place flags.
// Reading the config (open(...), json.load, cat) is not a write.
const CONFIG_WRITE_HINT = /(['"][wax]\+?b?['"]|\.write\w*\(|write_(text|bytes)|writeFile|\bdump\(|\s-[a-zA-Z]*i\b|--in-place|\bsponge\b|\bunlink|\bremove\(|\brename|>\s*['"]?[^\s'"]*reversa-config)/;

export function evaluateShell(command: string, projectRoot?: string, cwd?: string): Verdict {
	const configRefused: Verdict = {
		allowed: false,
		reason: `A política do Reversa proíbe o agente de criar ou editar \`${CONFIG_REL}\`, inclusive pelo shell. Alterações nesse arquivo são ato exclusivo do usuário. ${NO_BYPASS}`,
	};
	const base = projectRoot ?? cwd ?? process.cwd();
	const targets = shellWriteTargets(command, cwd ?? base);
	const configAbs = normalizeToolPath(CONFIG_REL, base);
	if (targets.includes(configAbs)) return configRefused;
	// A script that names the config and could write it (python -c, node -e, sed -i...).
	if (scriptWritesConfig(command)) return configRefused;
	if (!projectRoot) return { allowed: true };
	for (const target of targets) {
		const verdict = evaluateWrite(projectRoot, target);
		if (!verdict.allowed) return verdict;
	}
	return { allowed: true };
}

// Input fields that name the file a mutating tool writes.
const PATH_FIELDS = ["path", "file_path", "filePath", "notebook_path", "target", "destination"];
const MUTATING_TOOL = /(^|[_\-.])(write|edit|multi_?edit|apply_?patch|patch|notebook_?edit|create_?file|delete_?file|move_?file|rename)([_\-.]|$)/i;

export function mutatingToolPaths(toolName: string, input: Record<string, unknown>): string[] | undefined {
	if (toolName !== "write" && toolName !== "edit" && !MUTATING_TOOL.test(toolName)) return undefined;
	const paths: string[] = [];
	for (const field of PATH_FIELDS) {
		const value = input[field];
		if (typeof value === "string" && value) paths.push(value);
	}
	// Patch-style tools carry the file names inside the patch text.
	for (const value of Object.values(input)) {
		if (typeof value !== "string" || !value.includes("\n")) continue;
		for (const m of value.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$|^\+\+\+ (?:b\/)?(.+)$/gm)) {
			const p = (m[1] ?? m[2] ?? m[3])?.trim();
			if (p && p !== "/dev/null") paths.push(p);
		}
	}
	return paths;
}
