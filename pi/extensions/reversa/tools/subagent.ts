// reversa_subagent: isolated sub-agents for the skills that allow them
// (depth inspection lenses, debugger debate roles, Impeccable's critique
// assessments). Each task runs in its own `pi -p` process with this extension
// loaded, so the legacy-edit gate also holds inside the sub-agent.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { inheritedArgs } from "./subagent-args.ts";

export const DEPTH_ENV = "REVERSA_SUBAGENT_DEPTH";
const MAX_TASKS = 8;
const CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MIN = 30;

interface TaskResult {
	label: string;
	exitCode: number | null;
	timedOut: boolean;
	output: string;
	stderr: string;
}

interface SubagentDetails {
	model?: string;
	results: { label: string; exitCode: number | null; timedOut: boolean; chars: number }[];
}

const params = Type.Object({
	tasks: Type.Array(
		Type.Object({
			label: Type.Optional(Type.String({ description: "Short name of the role or lens" })),
			prompt: Type.String({
				description:
					"Self-contained instructions: the sub-agent sees none of this conversation. Name the files to read (for example the skill reference to follow) and what to return.",
			}),
		}),
		{ minItems: 1, maxItems: MAX_TASKS, description: "Tasks to run in parallel, each in an isolated context" },
	),
	model: Type.Optional(Type.String({ description: "provider/id for the sub-agents (default: the current model)" })),
	thinking: Type.Optional(Type.String({ description: "Thinking level for the sub-agents (default: the current one)" })),
	timeoutMinutes: Type.Optional(Type.Number({ description: `Per-task timeout in minutes (default ${DEFAULT_TIMEOUT_MIN})` })),
});

// The running pi is `node <cli.js>`: reuse it so the sub-agent matches this version.
function piCommand(): { command: string; prefix: string[] } {
	const script = process.argv[1];
	if (script && existsSync(script) && /(cli|pi)(\.[cm]?js)?$/.test(script)) return { command: process.execPath, prefix: [script] };
	return { command: "pi", prefix: [] };
}

function runTask(
	label: string,
	prompt: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<TaskResult> {
	const { command, prefix } = piCommand();
	const depth = Number(process.env[DEPTH_ENV] ?? "0") + 1;
	return new Promise((resolvePromise) => {
		const child = spawn(command, [...prefix, ...args, "--", prompt], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, [DEPTH_ENV]: String(depth) },
		});
		let output = "";
		let stderr = "";
		let timedOut = false;
		const kill = () => child.kill("SIGTERM");
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		signal?.addEventListener("abort", kill, { once: true });
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		const finish = (exitCode: number | null) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", kill);
			resolvePromise({ label, exitCode, timedOut, output: output.trim(), stderr: stderr.trim() });
		};
		child.on("error", (err) => {
			stderr += err.message;
			finish(null);
		});
		child.on("close", (code) => finish(code));
	});
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i], i);
		}
	});
	await Promise.all(workers);
	return results;
}

export function registerSubagentTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "reversa_subagent",
		label: "Reversa: subagentes",
		description:
			"Run one or more tasks as isolated sub-agents, in parallel (up to 4 at a time, 8 per call). Each sub-agent is a separate non-interactive pi process in the same project, with the Reversa skills and the legacy-edit policy loaded, and returns only its final answer. Sub-agents cannot ask the user questions.",
		promptSnippet: "reversa_subagent: isolated parallel sub-agents for Reversa skills that allow them",
		promptGuidelines: [
			"Use reversa_subagent only where a Reversa skill allows or requires sub-agents (parallel lenses, isolated debate roles or judges, isolated assessments) or the user asks for it; the Reversa orchestrators otherwise run their agents sequentially in this context.",
			"Give each reversa_subagent task a self-contained prompt: the files to read, the frozen inputs, the exact output format, and where (inside the Reversa folders) to write, if anywhere.",
		],
		parameters: params,
		async execute(_id, input, signal, onUpdate, ctx) {
			const model = input.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
			const thinking = input.thinking ?? (ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined);
			const args = ["-p", "--no-session", ...inheritedArgs(process.argv.slice(2))];
			if (model) args.push("--model", model);
			if (thinking) args.push("--thinking", thinking);
			const timeoutMs = Math.max(1, input.timeoutMinutes ?? DEFAULT_TIMEOUT_MIN) * 60_000;
			const tasks = input.tasks.map((t, i) => ({ label: t.label?.trim() || `task-${i + 1}`, prompt: t.prompt }));
			let done = 0;
			const results = await pool(tasks, CONCURRENCY, async (task) => {
				const result = await runTask(task.label, task.prompt, args, ctx.cwd, timeoutMs, signal);
				done++;
				onUpdate?.({
					content: [{ type: "text", text: `${done}/${tasks.length} sub-agente(s) concluído(s)` }],
					details: { model, results: [] },
				});
				return result;
			});

			const sections = results.map((r) => {
				const status = r.timedOut ? "timed out" : r.exitCode === 0 ? "ok" : `exit ${r.exitCode}`;
				const body = r.output || (r.stderr ? `(no output) stderr:\n${r.stderr.slice(-2000)}` : "(no output)");
				return `## ${r.label} [${status}]\n\n${body}`;
			});
			const truncated = truncateTail(sections.join("\n\n---\n\n"), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
			const text = truncated.truncated
				? `${truncated.content}\n\n[Output truncated to ${formatSize(DEFAULT_MAX_BYTES)} / ${DEFAULT_MAX_LINES} lines; ask the sub-agents to write long results to a file inside the Reversa folders.]`
				: truncated.content;
			const details: SubagentDetails = {
				model,
				results: results.map((r) => ({ label: r.label, exitCode: r.exitCode, timedOut: r.timedOut, chars: r.output.length })),
			};
			const allFailed = results.every((r) => r.exitCode !== 0);
			return { content: [{ type: "text", text }], details, isError: allFailed };
		},
	});
}
