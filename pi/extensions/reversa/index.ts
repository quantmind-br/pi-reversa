// Reversa for pi: the Reversa skills as slash commands, the CLI as pi
// commands, the legacy-edit policy as a hard tool gate, and the engine
// features the skills expect (interactive menu, sub-agents).
import { appendFileSync, existsSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { getImpeccableBundle } from "../../../lib/installer/bundled.js";
import { renderPolicyBlock } from "../../../lib/installer/policy.js";
import { exportDiagrams, findMmdc, parseExportArgs } from "./diagrams.ts";
import {
	type AskMerge,
	addEngines,
	applyUninstall,
	applyUpdate,
	enginesAvailableToAdd,
	type InstallAnswers,
	installProject,
	PI_ENGINE_ID,
	planUninstall,
	planUpdate,
} from "./install.ts";
import { packageName, packageVersion } from "./paths.ts";
import { describeOutcome, enforceSnapshot, type Snapshot, takeSnapshot } from "./guard.ts";
import { evaluateShell, evaluateWrite, mutatingToolPaths, normalizeToolPath } from "./policy.ts";
import { listSkills, shortDescription } from "./skills.ts";
import { describePolicy, findProjectRoot, folders, readPolicy, readState } from "./state.ts";
import { registerAskTool } from "./tools/ask.ts";
import { DEPTH_ENV, registerSubagentTool } from "./tools/subagent.ts";
import { NO_WEB_FLAG, registerWebTools } from "./tools/web.ts";

const REPORT = "reversa-report";
const NO_GATE_FLAG = "reversa-no-gate";
const CLI_COMMANDS = ["reversa-help", "reversa-install", "reversa-status", "reversa-update", "reversa-uninstall", "reversa-add-engine", "reversa-export-diagrams"];

interface ReportData {
	title: string;
	lines: string[];
	level: "info" | "warning" | "error";
}

// ---------- argument parsing ----------

export function parseArgs(args: string): { flags: Set<string>; values: Record<string, string>; positional: string[] } {
	const flags = new Set<string>();
	const values: Record<string, string> = {};
	const positional: string[] = [];
	const tokens = args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
	for (const raw of tokens) {
		const token = raw.replace(/^(["'])(.*)\1$/, "$2");
		const kv = token.match(/^(?:--)?([A-Za-z_][\w-]*)=(.*)$/);
		if (kv) values[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2");
		else if (token.startsWith("--")) flags.add(token.slice(2));
		else positional.push(token);
	}
	return { flags, values, positional };
}

// ---------- system prompt ----------

function piSpecifics(skillNames: string[]): string {
	return [
		"Reversa no pi (equivalências com as outras engines):",
		`- Os agentes do Reversa são as skills ${skillNames.filter((n) => n.startsWith("reversa")).length} \`reversa*\` e \`impeccable\`. O usuário as ativa com \`/reversa\`, \`/reversa-forward\`, \`/impeccable\`... (ou digitando só o nome, como \`reversa\`). Quando uma skill manda ler outra skill "na pasta irmã", leia o SKILL.md dela no mesmo diretório de skills da skill atual.`,
		"- Menu interativo da engine (AskUserQuestion no Claude Code): use a ferramenta `reversa_ask`, uma pergunta por chamada.",
		"- Subagentes: use `reversa_subagent` apenas onde a skill permite ou exige subagentes, ou quando o usuário pedir; fora disso as skills rodam em sequência neste contexto.",
		"- Comandos de terminal do Reversa: `npx reversa install|status|update|uninstall|add-engine|export-diagrams` equivalem aqui a `/reversa-install`, `/reversa-status`, `/reversa-update`, `/reversa-uninstall`, `/reversa-add-engine`, `/reversa-export-diagrams`. Quando uma skill mandar o usuário rodar um deles, indique o comando do pi.",
		"- Busca na web (WebSearch / WebFetch no Claude Code): use `reversa_web_search` para buscar e `reversa_web_fetch` para abrir as URLs encontradas. Se elas estiverem desligadas (--reversa-no-web) e não houver outra ferramenta de busca, siga o fallback sem busca da skill.",
	].join("\n");
}

function buildSection(cwd: string, skillNames: string[], gateOn: boolean): string {
	const root = findProjectRoot(cwd);
	if (!root) {
		return [
			"O pacote Reversa está carregado, mas este projeto ainda não tem `.reversa/`.",
			"Se o usuário iniciar um fluxo do Reversa, sugira `/reversa-install` (equivalente a `npx reversa install`) antes; as skills também sabem fazer a configuração mínima manualmente.",
			"",
			piSpecifics(skillNames),
		].join("\n");
	}
	const state = readState(root);
	const { outputFolder, forwardFolder } = folders(state);
	return [
		`Reversa instalado neste projeto (raiz: ${root}; fase: ${state?.phase ?? "não iniciada"}).`,
		"",
		"## Regra não-negociável",
		"",
		renderPolicyBlock({ outputFolder, forwardFolder }),
		"",
		gateOn
			? `Estado atual da política: ${describePolicy(readPolicy(root))}. No pi esta regra também é aplicada à força: escritas proibidas pelas ferramentas de edição são bloqueadas antes de executar. Um bloqueio é definitivo; não tente contorná-lo pelo shell.`
			: `Estado atual da política: ${describePolicy(readPolicy(root))}. O bloqueio automático está desligado nesta sessão (--${NO_GATE_FLAG}); a regra continua valendo por instrução.`,
		"",
		piSpecifics(skillNames),
	].join("\n");
}

// ---------- extension ----------

export default function reversa(pi: ExtensionAPI): void {
	const skills = listSkills();
	const skillNames = new Set(skills.map((s) => s.name));
	const depth = Number(process.env[DEPTH_ENV] ?? "0");

	pi.registerFlag(NO_GATE_FLAG, {
		description: "Reversa: do not block writes that the legacy-edit policy forbids (the rule still applies by instruction)",
		type: "boolean",
		default: false,
	});
	const gateOn = () => pi.getFlag(NO_GATE_FLAG) !== true;

	pi.registerFlag(NO_WEB_FLAG, {
		description: "Reversa: turn off reversa_web_search and reversa_web_fetch",
		type: "boolean",
		default: false,
	});

	registerAskTool(pi);
	registerWebTools(pi);
	if (depth < 1) registerSubagentTool(pi);

	pi.registerEntryRenderer<ReportData>(REPORT, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const color = data.level === "error" ? "error" : data.level === "warning" ? "warning" : "accent";
		const body = [theme.fg(color, theme.bold(data.title)), ...data.lines.map((l) => (l ? `  ${l}` : ""))].join("\n");
		return new Text(body, 1, 0);
	});

	const report = (ctx: ExtensionContext, title: string, lines: string[], level: ReportData["level"] = "info") => {
		if (ctx.mode === "tui") pi.appendEntry<ReportData>(REPORT, { title, lines, level });
		else if (ctx.hasUI) ctx.ui.notify([title, ...lines].join("\n"), level);
		else console.error([title, ...lines].join("\n"));
	};

	const refreshStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const root = findProjectRoot(ctx.cwd);
		if (!root) {
			ctx.ui.setStatus("reversa", undefined);
			return;
		}
		const state = readState(root);
		const policy = readPolicy(root);
		const lock = policy.kind === "unrestricted" || policy.kind === "restricted" ? "🔓" : "🔒";
		ctx.ui.setStatus("reversa", `Reversa ${lock} ${state?.phase ?? "não iniciada"}`);
	};

	pi.on("session_start", (_event, ctx) => refreshStatus(ctx));
	pi.on("agent_end", (_event, ctx) => refreshStatus(ctx));

	// Policy and pi specifics in the system prompt (the role of the entry file in other engines).
	pi.on("before_agent_start", (event, ctx) => {
		event.systemPromptOptions.sections.reversa = buildSection(ctx.cwd, [...skillNames], gateOn());
	});

	const shellSnapshots = new Map<string, { root: string; snap: Snapshot }>();

	// Optional audit trail of the gate (REVERSA_GATE_LOG=<file>), shared by sub-agents.
	const gateLog = (entry: Record<string, unknown>) => {
		const file = process.env.REVERSA_GATE_LOG;
		if (!file) return;
		try {
			appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), depth: Number(process.env[DEPTH_ENV] ?? 0), ...entry })}\n`);
		} catch {}
	};
	const refuse = (tool: string, input: unknown, reason: string) => {
		gateLog({ event: "blocked", tool, input, reason });
		return { block: true, reason };
	};

	// Hard gate: the Claude Code PreToolUse hook, always on in pi.
	pi.on("tool_call", (event, ctx) => {
		if (!gateOn()) return;
		const root = findProjectRoot(ctx.cwd);
		if (!root) return;
		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			const verdict = evaluateShell(event.input.command, root, ctx.cwd);
			if (!verdict.allowed) return refuse(event.toolName, event.input, verdict.reason);
			try {
				shellSnapshots.set(event.toolCallId, { root, snap: takeSnapshot(root) });
			} catch {}
			return;
		}
		const paths = mutatingToolPaths(event.toolName, event.input as Record<string, unknown>);
		if (!paths) return;
		for (const p of paths) {
			const verdict = evaluateWrite(root, normalizeToolPath(p, ctx.cwd));
			if (!verdict.allowed) return refuse(event.toolName, event.input, verdict.reason);
		}
	});

	// After a shell command: undo what it wrote to protected files (scripts included).
	pi.on("tool_result", (event) => {
		const entry = shellSnapshots.get(event.toolCallId);
		if (!entry) return;
		shellSnapshots.delete(event.toolCallId);
		let note: string | undefined;
		try {
			note = describeOutcome(enforceSnapshot(entry.root, entry.snap));
		} catch (error) {
			note = `[Reversa] Não foi possível conferir as escritas do comando: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!note) return;
		gateLog({ event: "undone", tool: event.toolName, input: event.input, note });
		return { content: [...event.content, { type: "text" as const, text: note }], isError: true };
	});

	// Bare activation for engines without slash commands: `reversa`, `reversa-forward args`.
	pi.on("input", (event) => {
		if (event.source === "extension") return { action: "continue" };
		const match = event.text.trim().match(/^([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/);
		if (!match || !skillNames.has(match[1])) return { action: "continue" };
		const rest = match[2]?.trim();
		return { action: "transform", text: `/skill:${match[1]}${rest ? ` ${rest}` : ""}` };
	});

	// Resolves when the run started by a command settles (or at once if none starts).
	let onSettled: (() => void) | undefined;
	let runStarted = false;
	pi.on("agent_start", () => {
		runStarted = true;
	});
	pi.on("agent_settled", () => {
		onSettled?.();
		onSettled = undefined;
	});
	const waitForRun = () =>
		new Promise<void>((resolveRun) => {
			runStarted = false;
			onSettled = resolveRun;
			setTimeout(() => {
				if (!runStarted && onSettled === resolveRun) {
					onSettled = undefined;
					resolveRun();
				}
			}, 5000);
		});

	// One slash command per skill: /reversa, /reversa-forward, /impeccable ...
	for (const skill of skills) {
		if (CLI_COMMANDS.includes(skill.name)) continue;
		pi.registerCommand(skill.name, {
			description: shortDescription(skill.description) || `Reversa: ${skill.name}`,
			handler: async (args, ctx) => {
				const text = `/skill:${skill.name}${args.trim() ? ` ${args.trim()}` : ""}`;
				if (!ctx.isIdle()) return pi.sendUserMessage(text, { expandPromptTemplates: true, deliverAs: "followUp" });
				// pi.sendUserMessage starts the run without awaiting it. Print and JSON modes
				// exit as soon as the command returns, so there the command waits for the run.
				const settled = ctx.hasUI ? undefined : waitForRun();
				pi.sendUserMessage(text, { expandPromptTemplates: true });
				await settled;
			},
		});
	}

	const askMergeFor = (ctx: ExtensionContext): AskMerge => async (entryFile) => {
		if (!ctx.hasUI) return "skip";
		const merge = "Mesclar: adicionar o conteúdo do Reversa ao final";
		const choice = await ctx.ui.select(`O arquivo "${entryFile}" já existe. O que fazer?`, [merge, "Pular: manter o arquivo como está"]);
		return choice === merge ? "merge" : "skip";
	};

	const multiSelect = async (ctx: ExtensionContext, title: string, items: { id: string; label: string }[]): Promise<string[]> => {
		const chosen: string[] = [];
		const done = "✓ Concluir";
		for (;;) {
			const remaining = items.filter((i) => !chosen.includes(i.id));
			if (remaining.length === 0) break;
			const picked = chosen.map((id) => items.find((i) => i.id === id)?.label).join(", ");
			const choice = await ctx.ui.select(`${title}${picked ? `\nSelecionadas: ${picked}` : ""}`, [done, ...remaining.map((i) => i.label)]);
			if (choice === undefined || choice === done) break;
			const item = remaining.find((i) => i.label === choice);
			if (item) chosen.push(item.id);
		}
		return chosen;
	};

	// ---------- /reversa-install ----------
	pi.registerCommand("reversa-install", {
		description: "Instala o Reversa no projeto atual (.reversa/, política, templates forward). Equivale a npx reversa install. Use --yes para aceitar os padrões",
		handler: async (args, ctx) => {
			const { flags, values } = parseArgs(args);
			const yes = flags.has("yes") || flags.has("defaults") || !ctx.hasUI;
			const root = findProjectRoot(ctx.cwd) ?? ctx.cwd;
			const existing = readState(root);
			if (existing && !yes) {
				const ok = await ctx.ui.confirm("Reversa já instalado", `Versão ${existing.version ?? "?"} em ${root}. Reinstalar / atualizar a configuração?`);
				if (!ok) return report(ctx, "Instalação cancelada.", []);
			}
			let defaultUser = "";
			try {
				defaultUser = userInfo().username;
			} catch {
				/* ignore */
			}
			const answers: InstallAnswers = {
				project_name: values.project ?? existing?.project ?? basename(root),
				user_name: values.user ?? existing?.user_name ?? defaultUser,
				chat_language: values.chat ?? existing?.chat_language ?? "pt-br",
				doc_language: values.doc ?? existing?.doc_language ?? "Português",
				output_folder: values.output ?? existing?.output_folder ?? "_reversa_sdd",
				git_strategy: values.git === "gitignore" ? "gitignore" : "commit",
				answer_mode: values.answers === "file" ? "file" : existing?.answer_mode === "file" && !values.answers ? "file" : "chat",
				engines: (values.engines ?? "").split(",").map((e) => e.trim()).filter(Boolean),
			};

			if (!yes) {
				const ask = async (title: string, current: string) => {
					const v = await ctx.ui.input(`${title}\n(Enter para manter: ${current || "vazio"})`, current);
					return v?.trim() || current;
				};
				answers.project_name = await ask("1. Nome do projeto", answers.project_name);
				answers.user_name = await ask("2. Como os agentes devem chamar você?", answers.user_name);
				answers.chat_language = await ask("3. Idioma das interações com os agentes", answers.chat_language);
				answers.doc_language = await ask("4. Idioma dos documentos e specs gerados", answers.doc_language);
				answers.output_folder = await ask("5. Pasta de saída das specs", answers.output_folder);
				const commit = "Commitar com o projeto (recomendado para times)";
				const git = await ctx.ui.select("6. Como tratar os artefatos no git?", [commit, "Adicionar ao .gitignore (uso pessoal)"]);
				if (git === undefined) return report(ctx, "Instalação cancelada.", []);
				answers.git_strategy = git === commit ? "commit" : "gitignore";
				const chat = "No chat (mais rápido)";
				const mode = await ctx.ui.select("7. Como prefere responder às perguntas dos agentes?", [chat, "No arquivo questions.md (mais organizado)"]);
				if (mode === undefined) return report(ctx, "Instalação cancelada.", []);
				answers.answer_mode = mode === chat ? "chat" : "file";
				const onlyPi = "Só o pi";
				const others = await ctx.ui.select("8. Instalar também para outras engines (colegas com Claude Code, Codex, Cursor...)?", [onlyPi, "Escolher outras engines"]);
				if (others !== undefined && others !== onlyPi) {
					const items = enginesAvailableToAdd(root).map((e) => ({ id: e.id, label: `${e.name}${e.star ? " ⭐" : ""}` }));
					answers.engines = await multiSelect(ctx, "Engines adicionais", items);
				}
			}
			if (!answers.user_name) answers.user_name = "dev";

			const result = await installProject(root, answers, { askMerge: askMergeFor(ctx) });
			refreshStatus(ctx);
			const extra = result.engines.filter((e) => e !== PI_ENGINE_ID);
			report(ctx, result.reinstall ? "Reversa reinstalado." : "Reversa instalado.", [
				`Projeto: ${answers.project_name}`,
				`Versão: ${result.version}`,
				`Engines: pi${extra.length ? `, ${extra.join(", ")}` : ""}`,
				`Agentes: ${result.agents.length} (servidos por este pacote; ${extra.length ? "copiados também para as outras engines" : "nada copiado para o projeto"})`,
				`Arquivos criados: ${result.created.length}`,
				...Object.entries(result.entryFiles).map(([f, s]) => `${f}: ${s}`),
				"",
				"→ Digite /reversa para começar a descoberta (ou só: reversa)",
				"→ Depois: /reversa-migrate, /reversa-docs, /reversa-forward; projeto novo: /reversa-new",
				"→ Defeitos: /reversa-debugger; qualidade de código: /reversa-refactor; preço: /reversa-pricing; front-end: /impeccable init",
				"→ A política de edição do legado é aplicada à força no pi (ver .reversa/reversa-config.json).",
				...impeccableNotice(),
			]);
		},
	});

	// ---------- /reversa-help ----------
	pi.registerCommand("reversa-help", {
		description: "Lista os comandos do Reversa no pi e os fluxos principais. Equivale a npx reversa --help",
		handler: async (_args, ctx) => {
			report(ctx, `Reversa v${packageVersion()} no pi`, [
				"Comandos (equivalem ao npx reversa <comando>):",
				"  /reversa-install           Instala o Reversa no projeto atual",
				"  /reversa-update            Atualiza os arquivos do projeto para a versão do pacote",
				"  /reversa-status            Mostra o estado da análise e a política de edição",
				"  /reversa-uninstall         Remove o Reversa do projeto",
				"  /reversa-add-engine        Adiciona suporte a outra engine",
				"  /reversa-export-diagrams   Exporta os diagramas Mermaid (--format=svg|png --output=<pasta>)",
				"",
				"Fluxos principais:",
				"  /reversa          Descobre e documenta um sistema existente",
				"  /reversa-new      Cria PRD e specs para um projeto novo",
				"  /reversa-forward  Implementa ou evolui código a partir das specs",
				"  /reversa-migrate  Planeja a migração de um sistema legado",
				"  /reversa-docs     Gera o mini-site visual da documentação",
				"  /reversa-agents-help   Catálogo completo dos agentes",
				"",
				`${skills.length} agentes disponíveis como /<nome>. Documentação: https://github.com/sandeco/reversa`,
			]);
		},
	});

	// ---------- /reversa-status ----------
	pi.registerCommand("reversa-status", {
		description: "Mostra o estado atual da análise do Reversa e a política de edição. Equivale a npx reversa status",
		handler: async (_args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			const state = root ? readState(root) : undefined;
			if (!root || !state) return report(ctx, "Reversa não está instalado neste diretório.", ["Rode /reversa-install para instalar."], "warning");
			const lines = [
				`Projeto:          ${state.project || "(não definido)"}`,
				`Usuário:          ${state.user_name || "(não definido)"}`,
				`Versão:           ${state.version || "?"} (pacote: ${packageVersion()})`,
				`Fase atual:       ${state.phase || "Não iniciada"}`,
				`Idioma do chat:   ${state.chat_language || "pt-br"}`,
				`Idioma dos docs:  ${state.doc_language || "pt-br"}`,
				`Engines:          ${(state.engines ?? []).join(", ") || "-"}`,
				`Política:         ${describePolicy(readPolicy(root))}${gateOn() ? "" : " (bloqueio desligado)"}`,
			];
			if (state.completed?.length) lines.push(`Concluídas:       ${state.completed.map((f) => `✓ ${f}`).join(", ")}`);
			if (state.pending?.length) lines.push(`Pendentes:        ${state.pending.map((f) => `○ ${f}`).join(", ")}`);
			report(ctx, "Reversa: status", lines);
		},
	});

	// ---------- /reversa-update ----------
	pi.registerCommand("reversa-update", {
		description: "Atualiza os arquivos do Reversa no projeto para a versão deste pacote, preservando o que você modificou. Equivale a npx reversa update",
		handler: async (args, ctx) => {
			const { flags } = parseArgs(args);
			const root = findProjectRoot(ctx.cwd);
			const plan = root ? planUpdate(root) : undefined;
			if (!root || !plan) return report(ctx, "Reversa não está instalado neste diretório.", ["Rode /reversa-install para instalar."], "warning");

			const lines: string[] = [];
			let latest: string | undefined;
			try {
				const res = await fetch(`https://registry.npmjs.org/${packageName()}/latest`, { signal: AbortSignal.timeout(5000) });
				if (res.ok) latest = ((await res.json()) as { version?: string }).version;
			} catch {
				/* offline */
			}
			if (latest && latest !== plan.packageVersion && newer(latest, plan.packageVersion)) {
				lines.push(`Há uma versão mais nova do Reversa no npm: v${latest} (este pacote: v${plan.packageVersion}).`, "Rode `pi update` (ou `pi update npm:reversa`), depois /reload e /reversa-update.", "");
			}
			if (plan.installedVersion === plan.packageVersion && plan.missing.length === 0 && !flags.has("force")) {
				return report(ctx, `O projeto já está na versão deste pacote (v${plan.packageVersion}).`, [...lines, "Use /reversa-update --force para reaplicar mesmo assim."]);
			}
			lines.push(`Versão no projeto: v${plan.installedVersion}  →  pacote: v${plan.packageVersion}`);
			if (plan.modified.length) lines.push(`${plan.modified.length} arquivo(s) modificado(s) por você serão mantidos:`, ...plan.modified.map((f) => `  ✎ ${f}`));
			if (plan.missing.length) lines.push(`${plan.missing.length} arquivo(s) ausente(s) serão restaurados:`, ...plan.missing.slice(0, 20).map((f) => `  + ${f}`));
			lines.push(`${plan.intact.length + plan.missing.length} arquivo(s) serão atualizados.`);

			if (!flags.has("yes")) {
				if (!ctx.hasUI) return report(ctx, "Atualização não confirmada.", [...lines, "Sem UI: rode /reversa-update --yes."], "warning");
				const ok = await ctx.ui.confirm("Confirmar atualização?", lines.join("\n"));
				if (!ok) return report(ctx, "Atualização cancelada.", []);
			}
			const result = applyUpdate(root, plan);
			refreshStatus(ctx);
			report(ctx, "Atualização concluída!", [
				...lines,
				"",
				result.configCreated
					? "+ .reversa/reversa-config.json criado com o padrão seguro (allowLegacyEdits: false)."
					: ".reversa/reversa-config.json já existia e foi mantido como está.",
				...(result.appendedTo.length ? [`+ Parágrafo da política anexado a: ${result.appendedTo.join(", ")} (seu conteúdo foi preservado).`] : []),
				...(result.refreshedSkillDirs.length ? [`Cópias de skills atualizadas em: ${result.refreshedSkillDirs.join(", ")}`] : []),
				"Para o Reversa escrever no código legado, edite o arquivo: allowLegacyEdits: true + allowedPaths com os globs desejados.",
				...impeccableNotice(),
			]);
		},
	});

	// ---------- /reversa-add-engine ----------
	pi.registerCommand("reversa-add-engine", {
		description: "Adiciona suporte a outra engine (Claude Code, Codex, Cursor...): copia as skills e cria o arquivo de entrada. Equivale a npx reversa add-engine",
		handler: async (args, ctx) => {
			const root = findProjectRoot(ctx.cwd);
			if (!root || !readState(root)) return report(ctx, "Reversa não está instalado neste diretório.", ["Rode /reversa-install primeiro."], "warning");
			const available = enginesAvailableToAdd(root);
			if (available.length === 0) return report(ctx, "Todas as engines já estão configuradas.", []);
			const { positional } = parseArgs(args);
			let selected = positional.flatMap((p) => p.split(",")).filter((id) => available.some((e) => e.id === id));
			if (selected.length === 0) {
				if (!ctx.hasUI) return report(ctx, "Informe as engines.", [`Disponíveis: ${available.map((e) => e.id).join(", ")}`], "warning");
				selected = await multiSelect(ctx, "Selecione as engines para adicionar", available.map((e) => ({ id: e.id, label: `${e.name}${e.star ? " ⭐" : ""}` })));
			}
			if (selected.length === 0) return report(ctx, "Nenhuma engine selecionada.", []);
			const names = await addEngines(root, selected, { askMerge: askMergeFor(ctx) });
			report(ctx, `${names.length} engine(s) adicionada(s).`, names.map((n) => `✓ ${n}`));
		},
	});

	// ---------- /reversa-uninstall ----------
	pi.registerCommand("reversa-uninstall", {
		description: "Remove o Reversa do projeto (só o que ele criou; nada do legado). Equivale a npx reversa uninstall",
		handler: async (args, ctx) => {
			const { flags, values } = parseArgs(args);
			const root = findProjectRoot(ctx.cwd);
			const plan = root ? planUninstall(root) : undefined;
			if (!root || !plan) return report(ctx, "Reversa não está instalado neste diretório.", [], "warning");
			const lines = [
				"Serão removidos:",
				...plan.toRemove.slice(0, 30).map((f) => `  ✗ ${f}`),
				...(plan.toRemove.length > 30 ? [`  ... e mais ${plan.toRemove.length - 30}`] : []),
				"  ✗ .reversa/",
				...(plan.hasOutputDir ? [`  ? ${plan.outputFolder}/ (perguntado à parte)`] : []),
				...(plan.modified.length ? [`${plan.modified.length} arquivo(s) modificado(s) por você serão mantidos:`, ...plan.modified.map((f) => `  ✎ ${f}`)] : []),
			];
			let removeOutput = flags.has("remove-output");
			if (values.confirm !== "remove") {
				if (!ctx.hasUI) return report(ctx, "Desinstalação não confirmada.", [...lines, "Sem UI: rode /reversa-uninstall --confirm=remove [--remove-output]."], "warning");
				const typed = await ctx.ui.input(`${lines.join("\n")}\n\nDigite "remove" para confirmar a desinstalação:`, "remove");
				if (typed?.trim() !== "remove") return report(ctx, "Desinstalação cancelada.", []);
				if (plan.hasOutputDir) removeOutput = await ctx.ui.confirm("Pasta de specs", `Remover também a pasta de especificações ${plan.outputFolder}/?`);
			}
			const result = applyUninstall(root, plan, removeOutput);
			refreshStatus(ctx);
			report(
				ctx,
				result.errors.length ? `Concluído com ${result.errors.length} erro(s).` : "Reversa removido com sucesso.",
				[
					...result.errors.map((e) => `Erro ao remover: ${e}`),
					plan.hasOutputDir ? (removeOutput ? `✗ ${plan.outputFolder}/ removida.` : `→ ${plan.outputFolder}/ mantida.`) : "",
					"Para tirar também as skills do pi: pi remove <fonte do pacote reversa>.",
				].filter(Boolean),
				result.errors.length ? "warning" : "info",
			);
		},
	});

	// ---------- /reversa-export-diagrams ----------
	pi.registerCommand("reversa-export-diagrams", {
		description: "Exporta os diagramas Mermaid das specs como SVG/PNG (--format=svg|png --output=<pasta>). Requer @mermaid-js/mermaid-cli",
		handler: async (args, ctx) => {
			let opts;
			try {
				opts = parseExportArgs(args);
			} catch (err) {
				return report(ctx, (err as Error).message, [], "error");
			}
			const root = findProjectRoot(ctx.cwd);
			const state = root ? readState(root) : undefined;
			if (!root || !state) return report(ctx, "Reversa não está instalado neste diretório.", ["Rode /reversa-install para instalar."], "warning");
			const mmdc = findMmdc(root);
			if (!mmdc) return report(ctx, "@mermaid-js/mermaid-cli não encontrado.", ["Instale com: npm install -g @mermaid-js/mermaid-cli", "Depois rode: /reversa-export-diagrams"], "warning");
			const { outputFolder } = folders(state);
			const sddPath = join(root, outputFolder);
			if (!existsSync(sddPath)) return report(ctx, `Pasta de saída não encontrada: ${outputFolder}`, ["Rode os agentes primeiro para gerar os artefatos."], "warning");
			let result;
			try {
				ctx.ui.setStatus("reversa-export", "Exportando diagramas...");
				result = exportDiagrams(root, sddPath, mmdc, opts);
			} catch (err) {
				return report(ctx, (err as Error).message, [], "error");
			} finally {
				ctx.ui.setStatus("reversa-export", undefined);
			}
			if (result.found === 0) return report(ctx, "Nenhum diagrama Mermaid encontrado.", ["Rode os agentes primeiro."], "warning");
			report(ctx, "Exportação concluída", [
				`${result.exported.length} exportado(s)${result.failed.length ? `, ${result.failed.length} erro(s)` : ""}`,
				...result.failed.map((f) => `✗ ${f.name}: ${f.error}`),
				`Pasta: ${result.outputDir}`,
			], result.failed.length ? "warning" : "info");
		},
	});
}

// Credit for the vendored Front-end Team, as the CLI prints after install and update.
function impeccableNotice(): string[] {
	const bundle = getImpeccableBundle() as { displayName?: string; version?: string; author?: string; homepage?: string; repository?: string } | null;
	if (!bundle) return [];
	return [
		"",
		`Time de Front-end: ${bundle.displayName ?? "Impeccable"} v${bundle.version ?? "?"}, de ${bundle.author ?? "Paul Bakaus"}, sob a Apache License 2.0 (LICENSE e NOTICE.md na pasta da skill impeccable).`,
		`${bundle.homepage ?? ""}  ·  ${bundle.repository ?? ""}`,
		"→ /impeccable init uma vez, depois /impeccable <comando> <alvo>. A primeira execução baixa o binário do Impeccable em ~/.impeccable/bin (precisa de rede).",
	];
}

function newer(a: string, b: string): boolean {
	const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
	const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
	return false;
}

