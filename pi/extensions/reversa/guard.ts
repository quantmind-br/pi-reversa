// Second line of the gate for shell commands. The tool_call check sees only the
// files a command names; a program or script can write any file. So before a
// shell command runs the guard records the state of the files the policy
// protects, and after it runs it puts back every protected file that changed.
//
// In a git work tree the state comes from `git status` (ignored files are out of
// scope): a protected file that was clean is restored from HEAD, a new untracked
// one is removed, and one that was already dirty is restored from a copy taken
// before the command. Outside git the guard compares size and mtime of the
// project's files and can only report what changed.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { toPosix } from "./paths.ts";
import { evaluateWrite } from "./policy.ts";

const MAX_BACKUP_BYTES = 8 * 1024 * 1024;
const MAX_WALK_FILES = 20000;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", "dist", "build", "target", ".next"]);

type GitSnapshot = { kind: "git"; top: string; dirty: Map<string, Buffer | null> };
type WalkSnapshot = { kind: "walk"; files: Map<string, string> };
export type Snapshot = GitSnapshot | WalkSnapshot;

export interface GuardOutcome {
	restored: string[];
	removed: string[];
	unrecoverable: string[];
}

// Interpreter and tool caches (bytecode, test caches) are not the user's code.
const isCache = (rel: string) => rel.split("/").some((seg) => SKIP_DIRS.has(seg) && seg !== "dist" && seg !== "build" && seg !== "target");

const forbidden = (root: string, abs: string) => !evaluateWrite(root, abs).allowed;

function git(top: string, args: string[]): string {
	return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

// Paths (relative to the work tree top) with any change against HEAD.
function dirtyPaths(top: string): Map<string, string> {
	const out = new Map<string, string>();
	const fields = git(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]).split("\0");
	for (const entry of fields) if (entry.length > 3) out.set(entry.slice(3), entry.slice(0, 2));
	return out;
}

function gitTop(root: string): string | undefined {
	try {
		return git(root, ["rev-parse", "--show-toplevel"]).trim() || undefined;
	} catch {
		return undefined;
	}
}

function walk(root: string): Map<string, string> {
	const files = new Map<string, string>();
	const stack = [root];
	while (stack.length && files.size < MAX_WALK_FILES) {
		const dir = stack.pop() as string;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const abs = join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name)) stack.push(abs);
			} else if (forbidden(root, abs)) {
				try {
					const s = lstatSync(abs);
					files.set(abs, `${s.size}:${s.mtimeMs}`);
				} catch {}
			}
		}
	}
	return files;
}

export function takeSnapshot(root: string): Snapshot {
	const top = gitTop(root);
	if (!top) return { kind: "walk", files: walk(root) };
	const dirty = new Map<string, Buffer | null>();
	for (const rel of dirtyPaths(top).keys()) {
		const abs = join(top, rel);
		if (!forbidden(root, abs)) continue;
		try {
			const s = statSync(abs);
			dirty.set(rel, s.isFile() && s.size <= MAX_BACKUP_BYTES ? readFileSync(abs) : null);
		} catch {
			dirty.set(rel, null); // already deleted
		}
	}
	return { kind: "git", top, dirty };
}

function sameContent(abs: string, before: Buffer): boolean {
	try {
		return readFileSync(abs).equals(before);
	} catch {
		return false;
	}
}

export function enforceSnapshot(root: string, snap: Snapshot): GuardOutcome {
	const outcome: GuardOutcome = { restored: [], removed: [], unrecoverable: [] };
	const show = (abs: string) => toPosix(relative(root, abs));
	if (snap.kind === "walk") {
		const after = walk(root);
		for (const [abs, sig] of after) if (snap.files.get(abs) !== sig) outcome.unrecoverable.push(show(abs));
		for (const abs of snap.files.keys()) if (!after.has(abs)) outcome.unrecoverable.push(show(abs));
		return outcome;
	}
	const { top } = snap;
	const toCheckout: string[] = [];
	for (const [rel, status] of dirtyPaths(top)) {
		const abs = join(top, rel);
		if (!forbidden(root, abs) || isCache(rel)) continue;
		if (!snap.dirty.has(rel)) {
			if (status === "??") {
				rmSync(abs, { force: true, recursive: true });
				outcome.removed.push(show(abs));
			} else toCheckout.push(rel);
			continue;
		}
		const before = snap.dirty.get(rel);
		if (before === null || before === undefined) continue; // deleted or too large before; nothing to compare
		if (!sameContent(abs, before)) {
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, before);
			outcome.restored.push(show(abs));
		}
	}
	// A dirty-before file the command deleted no longer shows a new status; put it back.
	for (const [rel, before] of snap.dirty) {
		const abs = join(top, rel);
		if (before && !existsSync(abs)) {
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, before);
			outcome.restored.push(show(abs));
		}
	}
	if (toCheckout.length) {
		git(top, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...toCheckout]);
		outcome.restored.push(...toCheckout.map((rel) => show(join(top, rel))));
	}
	return outcome;
}

export function describeOutcome(o: GuardOutcome): string | undefined {
	const parts: string[] = [];
	if (o.restored.length) parts.push(`restaurados: ${o.restored.join(", ")}`);
	if (o.removed.length) parts.push(`removidos: ${o.removed.join(", ")}`);
	if (o.unrecoverable.length) parts.push(`alterados e NÃO restaurados (projeto fora do git): ${o.unrecoverable.join(", ")}`);
	if (!parts.length) return undefined;
	return `[Reversa] O comando alterou arquivos que a política de .reversa/reversa-config.json protege; ${parts.join("; ")}. Escritas fora das pastas do Reversa (e de allowedPaths, quando liberadas) são decisão do usuário: não tente outra via.`;
}
