// Arguments a sub-agent inherits from the parent pi process (pure, testable).
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

// Options of the parent pi that decide which extensions, skills and project
// files load. The sub-agent repeats them, so it sees the same providers and
// loads this extension (and its gate) exactly as the parent did.
const VALUE_FLAGS = new Set(["-e", "--extension", "--skill", "--agent-dir", "--prompt-template"]);
const BARE_FLAGS = new Set(["-ne", "--no-extensions", "-ns", "--no-skills", "-a", "--approve", "-na", "--no-approve", "--offline", "--no-mcp", "-nc", "--no-context-files"]);

// Relative paths are resolved against the parent's working directory.
function absolutize(value: string): string {
	if (isAbsolute(value) || /^(npm|git|https?|ssh|builtin):/.test(value)) return value;
	const abs = resolve(process.cwd(), value);
	return existsSync(abs) ? abs : value;
}

export function inheritedArgs(argv: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		const eq = arg.indexOf("=");
		const name = eq === -1 ? arg : arg.slice(0, eq);
		if (VALUE_FLAGS.has(name)) {
			const value = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
			if (value === undefined) break;
			out.push(name, absolutize(value));
		} else if (BARE_FLAGS.has(arg)) out.push(arg);
	}
	return out;
}
