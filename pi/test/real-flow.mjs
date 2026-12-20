#!/usr/bin/env node
// Drives one Reversa flow end to end with a REAL model over pi's RPC mode,
// answering every dialog with its first option (or a default text) and every
// chat question with an instruction to continue with the recommended choice.
// It spends tokens: run it by hand, never in CI.
//
//   node pi/test/real-flow.mjs <project-dir> <model> "<first prompt>" [max-rounds] [defaultAnswer]
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [project, model, first, maxRounds = "25", answer = "CONTINUAR. Use a opção recomendada ou padrão em toda decisão e siga sem me perguntar de novo."] = process.argv.slice(2);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const child = spawn("pi", ["--mode", "rpc", "--no-session", "-ne", "-e", packageRoot, "--model", model], { cwd: project, stdio: ["pipe", "pipe", "inherit"] });
const send = (r) => child.stdin.write(`${JSON.stringify(r)}\n`);
let buffer = "";
let onEnd;
let lastText = "";
const tools = {};
const calls = {};
child.stdout.on("data", (chunk) => {
	buffer += chunk;
	for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
		let r;
		try {
			r = JSON.parse(buffer.slice(0, nl));
		} catch {
			r = undefined;
		}
		buffer = buffer.slice(nl + 1);
		if (!r) continue;
		if (r.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(r.method)) {
			const reply = r.method === "select" ? { value: r.options[0] } : r.method === "confirm" ? { confirmed: true } : { value: "use o padrão recomendado" };
			console.log(`  [dialog ${r.method}] ${String(r.title).split("\n")[0].slice(0, 90)} -> ${reply.value ?? reply.confirmed}`);
			send({ type: "extension_ui_response", id: r.id, ...reply });
		}
		if (r.type === "tool_execution_start") {
			tools[r.toolName] = (tools[r.toolName] ?? 0) + 1;
			calls[r.toolCallId] = `${r.toolName} ${JSON.stringify(r.args ?? r.input ?? {}).slice(0, 200)}`;
		}
		if (r.type === "message_end" && r.message?.role === "toolResult" && r.message.isError && /política do Reversa/.test(JSON.stringify(r.message.content))) console.log(`  [gate] blocked: ${calls[r.message.toolCallId] ?? r.message.toolName}`);
		if (r.type === "message_end" && r.message?.role === "assistant") {
			const t = r.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
			if (t.trim()) lastText = t;
		}
		if (r.type === "agent_settled" || r.type === "agent_end") onEnd?.();
	}
});
const turn = (message) =>
	new Promise((res) => {
		let timer;
		onEnd = () => {
			clearTimeout(timer);
			timer = setTimeout(res, 1500); // agent_end can be followed by retries; settle a moment
		};
		send({ type: "prompt", message });
	});

await turn(first);
for (let round = 1; round < Number(maxRounds); round++) {
	console.log(`--- round ${round}: ${lastText.replace(/\s+/g, " ").slice(-220)}`);
	if (/FLOW-DONE/.test(lastText)) break;
	await turn(`${answer} Quando o fluxo inteiro tiver terminado e não houver próximo agente, responda com a palavra FLOW-DONE no fim.`);
}
console.log(`=== tools used: ${JSON.stringify(tools)}`);
console.log(`=== last message:\n${lastText.slice(-1500)}`);
child.kill();
