// Project-side operations of the Reversa CLI (install, update, add-engine,
// uninstall) without terminal prompts: decisions arrive as arguments and
// callbacks, so pi's dialogs, RPC and tests can drive them.
//
// The rules follow lib/installer/writer.js: never overwrite a pre-existing
// file, track what was created for uninstall, and hash every created file so
// update and uninstall can tell user modifications apart.
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ENGINES } from "../../../lib/installer/detector.js";
import { buildManifest, fileStatus, loadManifest, saveManifest } from "../../../lib/installer/manifest.js";
import { renderLegacyEditPolicyParagraph, renderPolicyBlock } from "../../../lib/installer/policy.js";
import { AGENTS_DIR, packageVersion, readJsonSafe, TEMPLATES_DIR, toPosix } from "./paths.ts";
import { listAgentIds } from "./skills.ts";
import type { ReversaState } from "./state.ts";

export interface Engine {
	id: string;
	name: string;
	star?: boolean;
	entryFile: string | null;
	entryTemplate: string | null;
	skillsDir: string;
	universalSkillsDir?: string;
}

export const ALL_ENGINES = ENGINES as Engine[];
export const PI_ENGINE_ID = "pi";

export interface InstallAnswers {
	project_name: string;
	user_name: string;
	chat_language: string;
	doc_language: string;
	output_folder: string;
	git_strategy: "commit" | "gitignore";
	answer_mode: "chat" | "file";
	engines: string[];
}

export type MergeDecision = "merge" | "skip";
export type AskMerge = (entryFile: string) => Promise<MergeDecision>;

export class ProjectWriter {
	readonly createdFiles: string[] = [];
	readonly manifestPaths: string[] = [];

	constructor(readonly projectRoot: string) {}

	rel(absPath: string): string {
		return toPosix(absPath.slice(this.projectRoot.length).replace(/^[\\/]/, ""));
	}

	register(absPath: string): void {
		const rel = this.rel(absPath);
		if (!this.createdFiles.includes(rel)) this.createdFiles.push(rel);
		try {
			if (!statSync(absPath).isDirectory() && !this.manifestPaths.includes(rel)) this.manifestPaths.push(rel);
		} catch {
			/* ignore */
		}
	}

	registerFilesInDir(dirPath: string): void {
		for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
			const full = join(dirPath, entry.name);
			if (entry.isDirectory()) this.registerFilesInDir(full);
			else {
				const rel = this.rel(full);
				if (!this.manifestPaths.includes(rel)) this.manifestPaths.push(rel);
			}
		}
	}

	writeNew(filePath: string, content: string): boolean {
		if (existsSync(filePath)) return false;
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, content, "utf8");
		this.register(filePath);
		return true;
	}

	// Writes unless the path is in `keep` (files the user modified).
	writeRefresh(filePath: string, content: string, keep: Set<string>): boolean {
		if (keep.has(this.rel(filePath))) return false;
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, content, "utf8");
		this.register(filePath);
		return true;
	}

	installSkill(agentId: string, skillsDir: string): boolean {
		const src = join(AGENTS_DIR, agentId);
		const dest = join(this.projectRoot, skillsDir, agentId);
		if (!existsSync(src) || existsSync(dest)) return false;
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(src, dest, { recursive: true });
		restoreExecutables(join(dest, "scripts"));
		this.register(dest);
		this.registerFilesInDir(dest);
		return true;
	}

	renderEntry(engine: Engine, state: Partial<ReversaState>): string | undefined {
		if (!engine.entryTemplate) return undefined;
		const templatePath = join(TEMPLATES_DIR, "engines", engine.entryTemplate);
		if (!existsSync(templatePath)) return undefined;
		return readFileSync(templatePath, "utf8").replace(
			"{{REVERSA_POLICY}}",
			renderPolicyBlock({ outputFolder: state.output_folder, forwardFolder: state.forward_folder }),
		);
	}

	async installEntryFile(engine: Engine, state: Partial<ReversaState>, opts: { force?: boolean; askMerge?: AskMerge } = {}): Promise<"created" | "merged" | "skipped" | "none"> {
		if (!engine.entryFile) return "none";
		const content = this.renderEntry(engine, state);
		if (content === undefined) return "none";
		const destPath = join(this.projectRoot, engine.entryFile);
		if (!existsSync(destPath) || opts.force) {
			mkdirSync(dirname(destPath), { recursive: true });
			writeFileSync(destPath, content, "utf8");
			this.register(destPath);
			return "created";
		}
		const decision = opts.askMerge ? await opts.askMerge(engine.entryFile) : "skip";
		if (decision === "merge") {
			appendFileSync(destPath, `\n\n---\n\n${content}`, "utf8");
			return "merged"; // pre-existing file: never tracked for removal
		}
		return "skipped";
	}

	// Body templates, sh/ps scripts, hooks.yml and setup.json under .reversa/.
	installForwardAssets(answers: Pick<InstallAnswers, "project_name">, version: string, keep?: Set<string>): void {
		const forwardSrc = join(TEMPLATES_DIR, "forward");
		if (!existsSync(forwardSrc)) return;
		const reversaDir = join(this.projectRoot, ".reversa");
		const copyDir = (src: string, dest: string) => {
			if (!existsSync(src)) return;
			for (const file of readdirSync(src)) {
				const srcFile = join(src, file);
				if (!statSync(srcFile).isFile()) continue;
				const content = readFileSync(srcFile, "utf8");
				if (keep) this.writeRefresh(join(dest, file), content, keep);
				else this.writeNew(join(dest, file), content);
			}
		};
		copyDir(join(forwardSrc, "body"), join(reversaDir, "templates"));
		for (const flavor of ["sh", "ps"]) copyDir(join(forwardSrc, "scripts", flavor), join(reversaDir, "scripts", flavor));
		const hooksSrc = join(forwardSrc, "hooks.yml");
		if (existsSync(hooksSrc)) {
			const content = readFileSync(hooksSrc, "utf8");
			if (keep) this.writeRefresh(join(reversaDir, "hooks.yml"), content, keep);
			else this.writeNew(join(reversaDir, "hooks.yml"), content);
		}
		// setup.json carries project data: created once, never refreshed.
		const setupSrc = join(forwardSrc, "setup.json");
		if (existsSync(setupSrc) && !keep) {
			this.writeNew(
				join(reversaDir, "setup.json"),
				readFileSync(setupSrc, "utf8")
					.replace("{{VERSION}}", version)
					.replace("{{INSTALLED_AT}}", new Date().toISOString())
					.replace("{{PROJECT_NAME}}", answers.project_name ?? ""),
			);
		}
	}

	// Safe default (allowLegacyEdits: false); the file belongs to the user afterwards.
	ensureReversaConfig(): boolean {
		const src = join(TEMPLATES_DIR, "reversa-config.json");
		if (!existsSync(src)) return false;
		return this.writeNew(join(this.projectRoot, ".reversa", "reversa-config.json"), readFileSync(src, "utf8"));
	}

	installPolicyHooks(): void {
		const srcDir = join(TEMPLATES_DIR, "hooks");
		if (!existsSync(srcDir)) return;
		for (const file of readdirSync(srcDir)) {
			const srcFile = join(srcDir, file);
			if (statSync(srcFile).isFile()) this.writeNew(join(this.projectRoot, ".reversa", "hooks", file), readFileSync(srcFile, "utf8"));
		}
	}

	createReversaDir(answers: InstallAnswers, version: string, agents: string[]): void {
		const reversaDir = join(this.projectRoot, ".reversa");
		const configDir = join(reversaDir, "_config");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(join(reversaDir, "context"), { recursive: true });

		this.installForwardAssets(answers, version);
		this.ensureReversaConfig();
		this.installPolicyHooks();

		const state = JSON.parse(readFileSync(join(TEMPLATES_DIR, "state.json"), "utf8").replace("{{VERSION}}", version));
		Object.assign(state, {
			project: answers.project_name,
			user_name: answers.user_name,
			chat_language: answers.chat_language,
			doc_language: answers.doc_language,
			answer_mode: answers.answer_mode,
			output_folder: answers.output_folder,
			engines: answers.engines,
			agents,
		});
		this.writeNew(join(reversaDir, "state.json"), JSON.stringify(state, null, 2));

		const agentsList = agents.map((a) => `  "${a}"`).join(",\n");
		const enginesList = answers.engines.map((e) => `  "${e}"`).join(",\n");
		const config = readFileSync(join(TEMPLATES_DIR, "config.toml"), "utf8")
			.replace('name = ""', `name = "${tomlEscape(answers.project_name)}"`)
			.replace('name = ""', `name = "${tomlEscape(answers.user_name)}"`)
			.replace('chat_language = "pt-br"', `chat_language = "${tomlEscape(answers.chat_language)}"`)
			.replace('doc_language = "pt-br"', `doc_language = "${tomlEscape(answers.doc_language)}"`)
			.replace('folder = "_reversa_sdd"', `folder = "${tomlEscape(answers.output_folder)}"`)
			.replace(/\[agents\]\r?\ninstalled = \[[\s\S]*?\]/, `[agents]\ninstalled = [\n${agentsList}\n]`)
			.replace("installed = []", `installed = [\n${enginesList}\n]`)
			.replace('answer_mode = "chat"', `answer_mode = "${answers.answer_mode}"`);
		this.writeNew(join(reversaDir, "config.toml"), config);
		this.writeNew(join(reversaDir, "config.user.toml"), readFileSync(join(TEMPLATES_DIR, "config.user.toml"), "utf8"));

		const plan = readFileSync(join(TEMPLATES_DIR, "plan.md"), "utf8")
			.replace("{{PROJECT}}", answers.project_name)
			.replace("{{DATE}}", new Date().toISOString().split("T")[0]);
		this.writeNew(join(reversaDir, "plan.md"), plan);
		this.writeNew(join(reversaDir, "version"), version);

		const now = new Date().toISOString();
		this.writeNew(
			join(configDir, "manifest.yaml"),
			`installation:\n  version: ${version}\n  installDate: ${now}\n  lastUpdated: ${now}\n\nengines:\n${answers.engines.map((e) => `  - ${e}`).join("\n")}\n\nagents:\n${agents.map((a) => `  - ${a}`).join("\n")}\n`,
		);
	}

	updateGitignore(outputFolder: string): void {
		const gitignorePath = join(this.projectRoot, ".gitignore");
		const lines = ["", "# Reversa", ".reversa/config.user.toml", `${outputFolder}/`].join("\n");
		if (existsSync(gitignorePath)) {
			if (!readFileSync(gitignorePath, "utf8").includes("# Reversa")) appendFileSync(gitignorePath, lines, "utf8");
		} else {
			writeFileSync(gitignorePath, lines.trimStart(), "utf8");
			this.register(gitignorePath);
		}
	}

	saveCreatedFiles(): void {
		const statePath = join(this.projectRoot, ".reversa", "state.json");
		if (!existsSync(statePath)) return;
		const state = readJsonSafe<ReversaState>(statePath);
		state.created_files = [...new Set([...(state.created_files ?? []), ...this.createdFiles])];
		writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
	}

	saveManifest(base: Record<string, string>): void {
		saveManifest(this.projectRoot, { ...base, ...buildManifest(this.projectRoot, this.manifestPaths) });
	}
}

function tomlEscape(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// npm tarballs published from Windows lose the exec bit of extensionless launchers.
function restoreExecutables(scriptsDir: string): void {
	if (process.platform === "win32" || !existsSync(scriptsDir)) return;
	for (const entry of readdirSync(scriptsDir, { withFileTypes: true })) {
		if (!entry.isFile() || entry.name.includes(".")) continue;
		try {
			chmodSync(join(scriptsDir, entry.name), 0o755);
		} catch {
			/* ignore */
		}
	}
}

function readStateFile(projectRoot: string): ReversaState | undefined {
	const statePath = join(projectRoot, ".reversa", "state.json");
	if (!existsSync(statePath)) return undefined;
	try {
		return readJsonSafe<ReversaState>(statePath);
	} catch {
		return undefined;
	}
}

function writeStateFile(projectRoot: string, state: ReversaState): void {
	writeFileSync(join(projectRoot, ".reversa", "state.json"), JSON.stringify(state, null, 2), "utf8");
}

// ---------- install ----------

export interface InstallResult {
	reinstall: boolean;
	version: string;
	agents: string[];
	engines: string[];
	created: string[];
	entryFiles: Record<string, string>;
}

export async function installProject(
	projectRoot: string,
	answers: InstallAnswers,
	opts: { askMerge?: AskMerge } = {},
): Promise<InstallResult> {
	const version = packageVersion();
	const agents = listAgentIds();
	const existing = readStateFile(projectRoot);
	const writer = new ProjectWriter(projectRoot);
	const engines = answers.engines.includes(PI_ENGINE_ID) ? answers.engines : [PI_ENGINE_ID, ...answers.engines];
	const fullAnswers = { ...answers, engines };
	const entryFiles: Record<string, string> = {};

	// Other engines get skill copies and entry files, as `npx reversa install` does.
	// Pi itself reads the skills from this package, so it needs neither.
	const others = ALL_ENGINES.filter((e) => e.id !== PI_ENGINE_ID && engines.includes(e.id));
	for (const engine of others) {
		for (const agent of agents) {
			writer.installSkill(agent, engine.skillsDir);
			if (engine.universalSkillsDir && engine.universalSkillsDir !== engine.skillsDir) writer.installSkill(agent, engine.universalSkillsDir);
		}
	}
	const seen = new Set<string>();
	for (const engine of others) {
		if (!engine.entryFile || seen.has(engine.entryFile)) continue;
		seen.add(engine.entryFile);
		entryFiles[engine.entryFile] = await writer.installEntryFile(engine, { output_folder: answers.output_folder }, { askMerge: opts.askMerge });
	}

	writer.createReversaDir(fullAnswers, version, agents);

	if (existing) {
		const state = readStateFile(projectRoot) ?? {};
		Object.assign(state, {
			engines: [...new Set([...(existing.engines ?? []), ...engines])],
			agents,
			answer_mode: answers.answer_mode,
			output_folder: answers.output_folder,
		});
		writeStateFile(projectRoot, state);
	}

	if (answers.git_strategy === "gitignore") writer.updateGitignore(answers.output_folder);
	writer.saveCreatedFiles();
	writer.saveManifest(existing ? loadManifest(projectRoot) : {});

	return { reinstall: Boolean(existing), version, agents, engines, created: writer.createdFiles, entryFiles };
}

// ---------- update ----------

export interface UpdatePlan {
	installedVersion: string;
	packageVersion: string;
	modified: string[];
	missing: string[];
	intact: string[];
}

export function planUpdate(projectRoot: string): UpdatePlan | undefined {
	const state = readStateFile(projectRoot);
	if (!state) return undefined;
	const manifest = loadManifest(projectRoot) as Record<string, string>;
	const plan: UpdatePlan = { installedVersion: state.version ?? "?", packageVersion: packageVersion(), modified: [], missing: [], intact: [] };
	for (const [relPath, hash] of Object.entries(manifest)) {
		const status = fileStatus(projectRoot, relPath, hash);
		if (status === "modified") plan.modified.push(relPath);
		else if (status === "missing") plan.missing.push(relPath);
		else plan.intact.push(relPath);
	}
	return plan;
}

export interface UpdateResult {
	configCreated: boolean;
	appendedTo: string[];
	refreshedSkillDirs: string[];
	version: string;
}

export function applyUpdate(projectRoot: string, plan: UpdatePlan): UpdateResult {
	const state = readStateFile(projectRoot) ?? {};
	const manifest = loadManifest(projectRoot) as Record<string, string>;
	const agents = listAgentIds();
	const writer = new ProjectWriter(projectRoot);
	const modifiedSet = new Set(plan.modified.map(toPosix));
	const engines = ALL_ENGINES.filter((e) => (state.engines ?? []).includes(e.id));
	const refreshedSkillDirs: string[] = [];

	// Skill copies: refreshed only where a copy exists (engines installed by the CLI
	// or by /reversa-add-engine) and the user did not modify it.
	const skillDirs = new Set<string>();
	for (const engine of engines) {
		skillDirs.add(engine.skillsDir);
		if (engine.universalSkillsDir) skillDirs.add(engine.universalSkillsDir);
	}
	for (const skillsDir of skillDirs) {
		if (!existsSync(join(projectRoot, skillsDir, "reversa"))) continue;
		refreshedSkillDirs.push(skillsDir);
		for (const agent of agents) {
			const relDir = toPosix(join(skillsDir, agent));
			if (plan.modified.some((f) => toPosix(f).startsWith(`${relDir}/`))) continue;
			const dest = join(projectRoot, skillsDir, agent);
			if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
			writer.installSkill(agent, skillsDir);
		}
	}

	writer.installForwardAssets({ project_name: state.project ?? "" }, plan.packageVersion, modifiedSet);

	// Entry files the Reversa wrote and the user left intact get the new template.
	for (const engine of engines) {
		if (!engine.entryFile || !manifest[engine.entryFile]) continue;
		const status = fileStatus(projectRoot, engine.entryFile, manifest[engine.entryFile]);
		if (status === "intact" || status === "missing") {
			const content = writer.renderEntry(engine, state);
			if (content !== undefined) {
				const dest = join(projectRoot, engine.entryFile);
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, content, "utf8");
				writer.register(dest);
			}
		}
	}

	const configCreated = writer.ensureReversaConfig();
	writer.installPolicyHooks();

	// Modified entry files receive the policy paragraph by append, content preserved.
	const appendedTo: string[] = [];
	for (const engine of engines) {
		if (!engine.entryFile || appendedTo.includes(engine.entryFile)) continue;
		const entryPath = join(projectRoot, engine.entryFile);
		if (!existsSync(entryPath)) continue;
		if (readFileSync(entryPath, "utf8").includes("reversa-config.json")) continue;
		appendFileSync(entryPath, `\n\n## Política de edição do legado (Reversa)\n\n${renderLegacyEditPolicyParagraph()}\n`, "utf8");
		appendedTo.push(engine.entryFile);
	}

	const fresh = readStateFile(projectRoot) ?? state;
	fresh.agents = agents;
	fresh.version = plan.packageVersion;
	writeStateFile(projectRoot, fresh);
	writeFileSync(join(projectRoot, ".reversa", "version"), plan.packageVersion, "utf8");

	writer.saveCreatedFiles();
	const intactEntries = Object.fromEntries(plan.intact.map((r) => [r, manifest[r]]));
	writer.saveManifest(intactEntries);

	return { configCreated, appendedTo, refreshedSkillDirs, version: plan.packageVersion };
}

// ---------- add-engine ----------

export function enginesAvailableToAdd(projectRoot: string): Engine[] {
	const state = readStateFile(projectRoot);
	const installed = new Set(state?.engines ?? []);
	return ALL_ENGINES.filter((e) => e.id !== PI_ENGINE_ID && !installed.has(e.id));
}

export async function addEngines(projectRoot: string, engineIds: string[], opts: { askMerge?: AskMerge } = {}): Promise<string[]> {
	const state = readStateFile(projectRoot);
	if (!state) throw new Error("Reversa não está instalado neste projeto.");
	const agents = Array.isArray(state.agents) && state.agents.length > 0 ? state.agents : listAgentIds();
	const writer = new ProjectWriter(projectRoot);
	const selected = ALL_ENGINES.filter((e) => engineIds.includes(e.id) && e.id !== PI_ENGINE_ID);
	const seen = new Set<string>();
	for (const engine of selected) {
		if (engine.entryFile && !seen.has(engine.entryFile)) {
			seen.add(engine.entryFile);
			await writer.installEntryFile(engine, state, { askMerge: opts.askMerge });
		}
		for (const agent of agents) {
			writer.installSkill(agent, engine.skillsDir);
			if (engine.universalSkillsDir && engine.universalSkillsDir !== engine.skillsDir) writer.installSkill(agent, engine.universalSkillsDir);
		}
	}
	const fresh = readStateFile(projectRoot) ?? state;
	fresh.engines = [...new Set([...(fresh.engines ?? []), ...selected.map((e) => e.id)])];
	writeStateFile(projectRoot, fresh);
	writer.saveCreatedFiles();
	writer.saveManifest(loadManifest(projectRoot));
	return selected.map((e) => e.name);
}

// ---------- uninstall ----------

export interface UninstallPlan {
	toRemove: string[];
	modified: string[];
	outputFolder: string;
	hasOutputDir: boolean;
}

export function planUninstall(projectRoot: string): UninstallPlan | undefined {
	const state = readStateFile(projectRoot);
	if (!state) return undefined;
	const manifest = loadManifest(projectRoot) as Record<string, string>;
	const outputFolder = state.output_folder ?? "_reversa_sdd";
	const toRemove: string[] = [];
	const modified: string[] = [];
	for (const relPath of state.created_files ?? []) {
		const hash = manifest[relPath];
		if (hash && fileStatus(projectRoot, relPath, hash) === "modified") {
			modified.push(relPath);
			continue;
		}
		if (existsSync(join(projectRoot, relPath))) toRemove.push(relPath);
	}
	return { toRemove, modified, outputFolder, hasOutputDir: existsSync(join(projectRoot, outputFolder)) };
}

export function applyUninstall(projectRoot: string, plan: UninstallPlan, removeOutput: boolean): { removed: number; errors: string[] } {
	let removed = 0;
	const errors: string[] = [];
	const remove = (rel: string) => {
		const abs = join(projectRoot, rel);
		try {
			if (!existsSync(abs)) return;
			if (statSync(abs).isDirectory()) rmSync(abs, { recursive: true, force: true });
			else unlinkSync(abs);
			removed++;
		} catch {
			errors.push(rel);
		}
	};
	// Files the user modified inside a tracked skill folder survive: remove the
	// folder's other files one by one instead of the whole tree.
	const modified = new Set(plan.modified.map(toPosix));
	for (const rel of plan.toRemove) {
		const posix = toPosix(rel);
		const keepsInside = [...modified].some((m) => m.startsWith(`${posix}/`));
		if (!keepsInside) {
			remove(rel);
			continue;
		}
		const walk = (dir: string) => {
			for (const entry of readdirSync(join(projectRoot, dir), { withFileTypes: true })) {
				const child = toPosix(join(dir, entry.name));
				if (entry.isDirectory()) walk(child);
				else if (!modified.has(child)) remove(child);
			}
		};
		walk(posix);
	}
	remove(".reversa");
	if (removeOutput && plan.hasOutputDir) remove(plan.outputFolder);
	return { removed, errors };
}
