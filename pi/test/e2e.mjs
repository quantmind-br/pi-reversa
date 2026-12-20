#!/usr/bin/env node
// End-to-end test of the Reversa pi package over pi's RPC mode, with the
// scripted test provider instead of a model: no network, no tokens.
//
//   node pi/test/e2e.mjs            (needs `pi` on PATH)
//
// It installs Reversa in a scratch project, then checks the commands, the
// legacy-edit gate, the prompt section, skill dispatch, reversa_ask, update,
// add-engine and uninstall against the files on disk.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "reversa-pi-e2e-"));
const project = join(scratch, "legacy-app");
const agentDir = join(scratch, "agent");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(agentDir, { recursive: true });
writeFileSync(join(project, "src", "app.js"), "console.log('legacy');\n");
{
	const { execFileSync } = await import("node:child_process");
	const g = (...a) => execFileSync("git", ["-C", project, ...a], { stdio: "ignore" });
	g("init", "-q");
	g("add", "-A");
	g("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "legacy");
}

const child = spawn(
	"pi",
	["--mode", "rpc", "--no-session", "-ne", "-na", "--offline", "-e", packageRoot, "-e", join(here, "scripted-provider.ts"), "--model", "scripted/script-1"],
	{ cwd: project, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
);
let stderr = "";
child.stderr.on("data", (c) => (stderr += c));

const listeners = new Set();
const uiAnswers = []; // queued answers for dialogs, consumed in order
const notifications = [];
let buffer = "";
child.stdout.on("data", (chunk) => {
	buffer += chunk;
	for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
		const line = buffer.slice(0, nl);
		buffer = buffer.slice(nl + 1);
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record.type === "extension_ui_request") {
			if (record.method === "notify") notifications.push(record.message);
			else if (["select", "confirm", "input", "editor"].includes(record.method)) {
				const answer = uiAnswers.shift() ?? { cancelled: true };
				const value = typeof answer.pick === "function" ? { value: answer.pick(record.options ?? []) } : answer;
				send({ type: "extension_ui_response", id: record.id, ...value });
			}
		}
		for (const fn of listeners) fn(record);
	}
});
const send = (record) => child.stdin.write(`${JSON.stringify(record)}\n`);

function waitFor(predicate, ms = 20000) {
	return new Promise((res, rej) => {
		const timer = setTimeout(() => {
			listeners.delete(fn);
			rej(new Error(`timeout waiting; stderr:\n${stderr}`));
		}, ms);
		const fn = (r) => {
			if (predicate(r)) {
				clearTimeout(timer);
				listeners.delete(fn);
				res(r);
			}
		};
		listeners.add(fn);
	});
}

let seq = 0;
// Sends a prompt; for model turns returns the final assistant text and tool results.
async function prompt(message, { run = false } = {}) {
	const id = `p${++seq}`;
	const tools = [];
	const texts = [];
	const collect = (r) => {
		if (r.type === "message_end" && r.message?.role === "toolResult") tools.push(r.message);
		if (r.type === "message_end" && r.message?.role === "assistant")
			texts.push(r.message.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
	};
	listeners.add(collect);
	const done = run ? waitFor((r) => r.type === "agent_end") : null;
	send({ id, type: "prompt", message });
	const response = await waitFor((r) => r.type === "response" && r.id === id);
	assert.equal(response.success, true, `prompt rejected: ${JSON.stringify(response)}`);
	if (done) await done;
	listeners.delete(collect);
	const reportText = texts.reverse().find((t) => t.startsWith("REPORT "));
	return { response, tools, report: reportText ? JSON.parse(reportText.slice(7)) : undefined };
}

const results = [];
async function check(name, fn) {
	try {
		await fn();
		results.push(["ok", name]);
	} catch (err) {
		results.push(["FAIL", name, err.message]);
	}
}

const p = (...parts) => join(project, ...parts);
const lastNote = () => notifications[notifications.length - 1] ?? "";

await waitFor((r) => r.type === "response" || r.type === "extension_ui_request" || true, 100).catch(() => {});

await check("install --yes creates the .reversa structure", async () => {
	await prompt("/reversa-install --yes project=demo user=Ana git=gitignore");
	assert.match(lastNote(), /Reversa instalado/);
	for (const f of ["state.json", "config.toml", "config.user.toml", "plan.md", "version", "reversa-config.json", "setup.json", "hooks.yml", "_config/manifest.yaml", "_config/files-manifest.json", "templates/actions-template.md", "scripts/sh/verify-prerequisites.sh", "hooks/check-legacy-policy.mjs"]) {
		assert.ok(existsSync(p(".reversa", f)), `missing .reversa/${f}`);
	}
	const state = JSON.parse(readFileSync(p(".reversa", "state.json"), "utf8"));
	assert.equal(state.project, "demo");
	assert.equal(state.user_name, "Ana");
	assert.deepEqual(state.engines, ["pi"]);
	assert.ok(state.agents.includes("reversa-scout") && state.agents.includes("impeccable"));
	assert.match(readFileSync(p(".reversa", "config.toml"), "utf8"), /name = "demo"/);
	assert.match(readFileSync(p(".gitignore"), "utf8"), /_reversa_sdd\//);
	assert.ok(!existsSync(p("AGENTS.md")), "pi-only install must not create entry files");
});

await check("help lists the pi commands", async () => {
	await prompt("/reversa-help");
	assert.match(lastNote(), /\/reversa-export-diagrams/);
	assert.match(lastNote(), /78 agentes|\d+ agentes/);
});

await check("status reports the project", async () => {
	await prompt("/reversa-status");
	assert.match(lastNote(), /Projeto:\s+demo/);
	assert.match(lastNote(), /allowLegacyEdits=false/);
});

await check("interactive reinstall asks every question", async () => {
	uiAnswers.push(
		{ confirmed: true }, // reinstall?
		{ value: "" }, { value: "Beatriz" }, { value: "" }, { value: "" }, { value: "" }, // project, user, chat, doc, output
		{ pick: (o) => o[0] }, // git: commit
		{ pick: (o) => o.find((x) => x.includes("questions.md")) }, // answers in file
		{ pick: (o) => o[0] }, // only pi
	);
	await prompt("/reversa-install");
	assert.match(lastNote(), /Reversa reinstalado/);
	assert.equal(uiAnswers.length, 0, "not every dialog was asked");
	const state = JSON.parse(readFileSync(p(".reversa", "state.json"), "utf8"));
	assert.equal(state.answer_mode, "file");
	assert.equal(state.project, "demo");
});

await check("system prompt carries the policy section", async () => {
	const { report } = await prompt("hello", { run: true });
	assert.ok(report?.reversaSection, "no <reversa> section");
	assert.ok(report.policyInPrompt, "policy missing from prompt");
	assert.ok(report.tools.includes("reversa_ask") && report.tools.includes("reversa_subagent"));
});

await check("gate blocks a legacy write", async () => {
	const { tools } = await prompt('CALL write {"path":"src/app.js","content":"hacked"}', { run: true });
	assert.equal(tools[0]?.isError, true);
	assert.match(JSON.stringify(tools[0].content), /política do Reversa proíbe alterar `src\/app.js`/);
	assert.equal(readFileSync(p("src", "app.js"), "utf8"), "console.log('legacy');\n");
});

await check("gate allows Reversa folders", async () => {
	const { tools } = await prompt('CALL write {"path":"_reversa_sdd/inventory.md","content":"# ok"}', { run: true });
	assert.notEqual(tools[0]?.isError, true, JSON.stringify(tools[0]?.content));
	assert.equal(readFileSync(p("_reversa_sdd", "inventory.md"), "utf8"), "# ok");
});

await check("gate protects reversa-config.json from tools and shell", async () => {
	const a = await prompt('CALL write {"path":".reversa/reversa-config.json","content":"{\\"allowLegacyEdits\\":true}"}', { run: true });
	assert.equal(a.tools[0]?.isError, true);
	const b = await prompt('CALL bash {"command":"echo {} > .reversa/reversa-config.json"}', { run: true });
	assert.equal(b.tools[0]?.isError, true);
	assert.match(readFileSync(p(".reversa", "reversa-config.json"), "utf8"), /"allowLegacyEdits": false/);
});

await check("gate blocks a legacy write from bash", async () => {
	const { tools } = await prompt('CALL bash {"command":"cd src && echo hacked > app.js"}', { run: true });
	assert.equal(tools[0]?.isError, true, JSON.stringify(tools[0]?.content));
	assert.equal(readFileSync(p("src", "app.js"), "utf8"), "console.log('legacy');\n");
	const ok = await prompt('CALL bash {"command":"echo nota >> _reversa_sdd/notes.md"}', { run: true });
	assert.notEqual(ok.tools[0]?.isError, true, JSON.stringify(ok.tools[0]?.content));
});

await check("shell guard undoes what a script writes to legacy files", async () => {
	const script = "require('fs').writeFileSync('src/app.js','by script');require('fs').writeFileSync('src/new.js','x');require('fs').writeFileSync('_reversa_sdd/by-script.md','ok')";
	const { tools } = await prompt(`CALL bash ${JSON.stringify({ command: `node -e "${script}"` })}`, { run: true });
	assert.equal(tools[0]?.isError, true, JSON.stringify(tools[0]?.content));
	assert.match(JSON.stringify(tools[0].content), /restaurados: src\/app.js; removidos: src\/new.js/);
	assert.equal(readFileSync(p("src", "app.js"), "utf8"), "console.log('legacy');\n");
	assert.equal(existsSync(p("src", "new.js")), false);
	assert.equal(readFileSync(p("_reversa_sdd", "by-script.md"), "utf8"), "ok");
});

await check("every one of the 78 skills dispatches from its slash command", async () => {
	const names = readdirSync(join(packageRoot, "agents"), { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(packageRoot, "agents", d.name, "SKILL.md"))).map((d) => d.name);
	assert.equal(names.length, 78);
	const failed = [];
	for (const name of names) {
		const { report } = await prompt(`/${name} arg-${name}`, { run: true });
		if (!report?.head.startsWith(`<skill name="${name}"`) || !report.tail.endsWith(`arg-${name}`)) failed.push(name);
	}
	assert.deepEqual(failed, []);
});

await check("allowedPaths globs are honored", async () => {
	writeFileSync(p(".reversa", "reversa-config.json"), JSON.stringify({ version: 1, allowLegacyEdits: true, allowedPaths: ["src/**"] }));
	const a = await prompt('CALL edit {"path":"src/app.js","edits":[{"oldText":"legacy","newText":"modern"}]}', { run: true });
	assert.notEqual(a.tools[0]?.isError, true, JSON.stringify(a.tools[0]?.content));
	assert.match(readFileSync(p("src", "app.js"), "utf8"), /modern/);
	const b = await prompt('CALL write {"path":"lib/other.js","content":"x"}', { run: true });
	assert.equal(b.tools[0]?.isError, true);
	assert.ok(!existsSync(p("lib", "other.js")));
	writeFileSync(p(".reversa", "reversa-config.json"), JSON.stringify({ version: 1, allowLegacyEdits: false, allowedPaths: [] }));
});

await check("/reversa dispatches the reversa skill", async () => {
	const { report } = await prompt("/reversa", { run: true });
	assert.match(report?.head ?? "", /^<skill name="reversa" location="/);
	const withArgs = await prompt("/reversa-new expresso uma ideia", { run: true });
	assert.match(withArgs.report?.head ?? "", /^<skill name="reversa-new"/);
	assert.match(withArgs.report.tail, /\n\nexpresso uma ideia$/);
});

await check("plain prompts that start with a skill-like word stay untouched", async () => {
	const { report } = await prompt("reversa, o que você faz?", { run: true });
	assert.equal(report?.head, "reversa, o que você faz?");
});

await check("bare skill name with arguments dispatches the skill", async () => {
	const { report } = await prompt("reversa-forward nova feature de login", { run: true });
	assert.match(report?.head ?? "", /^<skill name="reversa-forward"/);
	assert.match(report.tail, /<\/skill>\n\nnova feature de login$/);
});

await check("reversa_ask returns the chosen option", async () => {
	uiAnswers.push({ pick: (options) => options.find((o) => o.includes("Beta")) });
	const { tools } = await prompt('CALL reversa_ask {"question":"Qual?","options":[{"label":"Alfa"},{"label":"Beta","description":"segunda"}]}', { run: true });
	assert.match(JSON.stringify(tools[0]?.content), /User selected: Beta/);
});

await check("reversa_ask free text through Outro", async () => {
	uiAnswers.push({ pick: (options) => options.find((o) => o.startsWith("Outro")) }, { value: "minha resposta" });
	const { tools } = await prompt('CALL reversa_ask {"question":"Qual?","options":[{"label":"Alfa"}]}', { run: true });
	assert.match(JSON.stringify(tools[0]?.content), /User wrote: minha resposta/);
});

await check("reversa_subagent runs an isolated sub-agent", async () => {
	const { tools } = await prompt('CALL reversa_subagent {"tasks":[{"label":"lens","prompt":"sub hello"}]}', { run: true });
	const text = JSON.stringify(tools[0]?.content);
	assert.notEqual(tools[0]?.isError, true, text);
	assert.match(text, /## lens \[ok\]/);
	assert.match(text, /REPORT/);
	assert.match(text, /reversaSection\\+":true/);
});

await check("update refreshes and keeps user edits", async () => {
	writeFileSync(p(".reversa", "templates", "actions-template.md"), "custom by user\n");
	rmSync(p(".reversa", "scripts", "sh", "prepare-roadmap.sh"));
	await prompt("/reversa-update --yes --force");
	assert.match(lastNote(), /Atualização concluída/);
	assert.equal(readFileSync(p(".reversa", "templates", "actions-template.md"), "utf8"), "custom by user\n");
	assert.ok(existsSync(p(".reversa", "scripts", "sh", "prepare-roadmap.sh")), "missing file not restored");
});

await check("add-engine installs Claude Code files", async () => {
	await prompt("/reversa-add-engine claude-code");
	assert.match(lastNote(), /Claude Code/);
	assert.ok(existsSync(p("CLAUDE.md")));
	assert.match(readFileSync(p("CLAUDE.md"), "utf8"), /reversa-config\.json/);
	assert.ok(existsSync(p(".claude", "skills", "reversa", "SKILL.md")));
	assert.ok(existsSync(p(".agents", "skills", "reversa-scout", "SKILL.md")));
	const state = JSON.parse(readFileSync(p(".reversa", "state.json"), "utf8"));
	assert.deepEqual(state.engines, ["pi", "claude-code"]);
});

await check("export-diagrams reports a missing mermaid-cli or exports", async () => {
	await prompt("/reversa-export-diagrams --format=svg");
	assert.match(lastNote(), /mermaid-cli não encontrado|Nenhum diagrama|Exportação concluída/);
});

await check("uninstall removes only what Reversa created", async () => {
	await prompt("/reversa-uninstall --confirm=remove");
	assert.match(lastNote(), /Reversa removido/);
	assert.ok(!existsSync(p(".reversa")));
	assert.ok(!existsSync(p("CLAUDE.md")));
	assert.ok(!existsSync(p(".claude", "skills", "reversa")));
	assert.ok(existsSync(p("src", "app.js")), "legacy file removed");
	assert.ok(existsSync(p("_reversa_sdd", "inventory.md")), "output folder removed without being asked");
});

await check("skill commands also run in print mode (pi -p)", async () => {
	const { execFileSync } = await import("node:child_process");
	const out = execFileSync("pi", ["-p", "-ne", "--no-session", "--offline", "-e", packageRoot, "-e", join(here, "scripted-provider.ts"), "--model", "scripted/script-1", "/reversa-scout xyz"], { cwd: project, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["ignore", "pipe", "pipe"], timeout: 60000 }).toString();
	assert.match(out, /REPORT .*<skill name=\\"reversa-scout\\"/);
});

child.kill();
rmSync(scratch, { recursive: true, force: true });
for (const [status, name, detail] of results) console.log(`${status === "ok" ? "✓" : "✗"} ${name}${detail ? `\n    ${detail.split("\n").join("\n    ")}` : ""}`);
const failed = results.filter((r) => r[0] !== "ok").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
