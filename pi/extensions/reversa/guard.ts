// Second line of the gate for shell commands. The tool_call check sees only the
// files a command names; a program or script can write any file. So before a
// shell command runs the guard records the state of the files the policy
// protects, and after it runs it puts back every protected file that changed.
//
// In a git work tree the state comes from `git status` (ignored files are out of
// scope): a protected file that was clean is restored from HEAD, a new untracked
// one is removed, and one that was already dirty is restored from a copy taken
// before the command. Outside git the guard copies the protected files (up to
// 64 MiB) and restores them the same way; past that it only reports changes.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { toPosix } from "./paths.ts";
import { evaluateWrite } from "./policy.ts";

const MAX_BACKUP_BYTES = 8 * 1024 * 1024;
const MAX_WALK_FILES = 20000;
// Outside git the guard keeps a copy of the protected files while they fit here.
const MAX_WALK_COPY_BYTES = 64 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", "dist", "build", "target", ".next"]);

// Per file: its bytes, or a size:mtime signature when over the copy budget, or null if absent.
type GitSnapshot = { kind: "git"; top: string; dirty: Map<string, Buffer | string | null> };
type WalkSnapshot = { kind: "walk"; files: Map<string, string>; copies: Map<string, Buffer> | undefined };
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

// Paths (relative to the work tree top) with any change against HEAD, plus
// git-ignored files ("!!"): those are protected too, from the pre-command copy.
function dirtyPaths(top: string): Map<string, string> {
	const out = new Map<string, string>();
	const fields = git(top, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--no-renames"]).split("\0");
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

function copyAll(files: Map<string, string>): Map<string, Buffer> | undefined {
	let total = 0;
	for (const sig of files.values()) total += Number(sig.split(":")[0]);
	if (total > MAX_WALK_COPY_BYTES || files.size >= MAX_WALK_FILES) return undefined;
	const copies = new Map<string, Buffer>();
	for (const abs of files.keys()) {
		try {
			copies.set(abs, readFileSync(abs));
		} catch {}
	}
	return copies;
}

export function takeSnapshot(root: string): Snapshot {
	const top = gitTop(root);
	if (!top) {
		const files = walk(root);
		return { kind: "walk", files, copies: copyAll(files) };
	}
	const dirty = new Map<string, Buffer | string | null>();
	let budget = MAX_WALK_COPY_BYTES;
	for (const rel of dirtyPaths(top).keys()) {
		const abs = join(top, rel);
		if (!forbidden(root, abs) || isCache(rel)) continue;
		try {
			const s = statSync(abs);
			if (!s.isFile()) continue;
			if (s.size <= MAX_BACKUP_BYTES && s.size <= budget) {
				dirty.set(rel, readFileSync(abs));
				budget -= s.size;
			} else dirty.set(rel, `${s.size}:${s.mtimeMs}`);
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
		const changed = [...after].filter(([abs, sig]) => snap.files.get(abs) !== sig).map(([abs]) => abs);
		const gone = [...snap.files.keys()].filter((abs) => !after.has(abs));
		for (const abs of [...changed, ...gone]) {
			const before = snap.copies?.get(abs);
			if (!snap.files.has(abs) && snap.copies) {
				rmSync(abs, { force: true });
				outcome.removed.push(show(abs));
			} else if (before) {
				if (sameContent(abs, before)) continue; // touched, same bytes
				mkdirSync(dirname(abs), { recursive: true });
				writeFileSync(abs, before);
				outcome.restored.push(show(abs));
			} else outcome.unrecoverable.push(show(abs));
		}
		return outcome;
	}
	const { top } = snap;
	const toCheckout: string[] = [];
	for (const [rel, status] of dirtyPaths(top)) {
		const abs = join(top, rel);
		if (!forbidden(root, abs) || isCache(rel)) continue;
		if (!snap.dirty.has(rel)) {
			if (status === "??" || status === "!!") {
				rmSync(abs, { force: true, recursive: true });
				outcome.removed.push(show(abs));
			} else toCheckout.push(rel);
			continue;
		}
		const before = snap.dirty.get(rel);
		if (before === null || before === undefined) continue; // absent before: a new status would show
		if (typeof before === "string") {
			let now = "";
			try {
				const st = statSync(abs);
				now = `${st.size}:${st.mtimeMs}`;
			} catch {}
			if (now !== before) outcome.unrecoverable.push(show(abs));
			continue;
		}
		if (!sameContent(abs, before)) {
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, before);
			outcome.restored.push(show(abs));
		}
	}
	// A dirty-before file the command deleted no longer shows a new status; put it back.
	for (const [rel, before] of snap.dirty) {
		const abs = join(top, rel);
		if (before instanceof Buffer && !existsSync(abs)) {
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
	if (o.unrecoverable.length) parts.push(`alterados e NÃO restaurados (grandes demais para a cópia prévia): ${o.unrecoverable.join(", ")}`);
	if (!parts.length) return undefined;
	return `[Reversa] O comando alterou arquivos que a política de .reversa/reversa-config.json protege; ${parts.join("; ")}. Escritas fora das pastas do Reversa (e de allowedPaths, quando liberadas) são decisão do usuário: não tente outra via.`;
}
