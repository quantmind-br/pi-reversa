// Locations inside the Reversa package, resolved from this module so they work
// for a local checkout, a git install and an npm install alike.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(EXTENSION_DIR, "..", "..", "..");
export const AGENTS_DIR = join(PACKAGE_ROOT, "agents");
export const TEMPLATES_DIR = join(PACKAGE_ROOT, "templates");
export const EXTENSION_ENTRY = join(EXTENSION_DIR, "index.ts");

export function readJsonSafe<T = any>(filePath: string): T {
	return JSON.parse(readFileSync(filePath, "utf8").replace(/^﻿/, "")) as T;
}

export function packageVersion(): string {
	try {
		return readJsonSafe<{ version?: string }>(join(PACKAGE_ROOT, "package.json")).version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

export function packageName(): string {
	try {
		return readJsonSafe<{ name?: string }>(join(PACKAGE_ROOT, "package.json")).name ?? "reversa";
	} catch {
		return "reversa";
	}
}

export function toPosix(p: string): string {
	return p.replace(/\\/g, "/");
}
