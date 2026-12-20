// Catalog of the skills shipped in agents/: every folder with a SKILL.md.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_DIR } from "./paths.ts";

export interface SkillInfo {
	name: string;
	description: string;
	userInvoked: boolean;
	dir: string;
}

function frontmatter(text: string): string {
	const match = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);
	return match ? match[1] : "";
}

function readDescription(fm: string): string {
	const lines = fm.split("\n");
	const start = lines.findIndex((l) => /^description:/.test(l));
	if (start === -1) return "";
	const first = lines[start].replace(/^description:\s*/, "");
	const parts: string[] = [];
	if (first && !/^[>|][-+]?$/.test(first)) parts.push(first);
	for (let i = start + 1; i < lines.length; i++) {
		if (/^[A-Za-z][\w-]*:/.test(lines[i])) break;
		parts.push(lines[i].trim());
	}
	return parts.join(" ").replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
}

export function listSkills(agentsDir: string = AGENTS_DIR): SkillInfo[] {
	if (!existsSync(agentsDir)) return [];
	const skills: SkillInfo[] = [];
	for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const file = join(agentsDir, entry.name, "SKILL.md");
		if (!existsSync(file)) continue;
		const fm = frontmatter(readFileSync(file, "utf8"));
		const name = fm.match(/^name:\s*(.+)$/m)?.[1].trim().replace(/^["']|["']$/g, "") || entry.name;
		skills.push({
			name,
			description: readDescription(fm),
			userInvoked: /^disable-model-invocation:\s*true\s*$/m.test(fm),
			dir: join(agentsDir, entry.name),
		});
	}
	return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export function listAgentIds(agentsDir: string = AGENTS_DIR): string[] {
	if (!existsSync(agentsDir)) return [];
	return readdirSync(agentsDir, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort();
}

export function shortDescription(text: string, max = 110): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}
