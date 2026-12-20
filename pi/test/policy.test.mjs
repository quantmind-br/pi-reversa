// Unit tests of the legacy-edit gate (pi/extensions/reversa/policy.ts).
//   node --test pi/test/*.test.mjs   (Node 22.18+ / 23.6+ strips the TypeScript types)
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { evaluateShell, evaluateWrite, globToRegex, mutatingToolPaths, normalizeToolPath } from "../extensions/reversa/policy.ts";
import { inheritedArgs } from "../extensions/reversa/tools/subagent-args.ts";

const root = mkdtempSync(join(tmpdir(), "reversa-policy-"));
mkdirSync(join(root, ".reversa"), { recursive: true });
writeFileSync(join(root, ".reversa", "state.json"), JSON.stringify({ output_folder: "specs_out", forward_folder: "fw" }));
after(() => rmSync(root, { recursive: true, force: true }));

const config = (value) => writeFileSync(join(root, ".reversa", "reversa-config.json"), typeof value === "string" ? value : JSON.stringify(value));
const at = (rel) => join(root, rel);

test("globs: * stays in one segment, ** crosses segments, ? is one char", () => {
	assert.ok(globToRegex("src/*.js").test("src/a.js"));
	assert.ok(!globToRegex("src/*.js").test("src/x/a.js"));
	assert.ok(globToRegex("src/**").test("src/x/y/a.js"));
	assert.ok(globToRegex("src/**/*.ts").test("src/x/a.ts"));
	assert.ok(globToRegex("a?.md").test("ab.md"));
	assert.ok(!globToRegex("a?.md").test("a/.md"));
	assert.ok(!globToRegex("src.js").test("srcxjs"));
});

test("missing config blocks legacy writes, Reversa folders stay writable", () => {
	rmSync(join(root, ".reversa", "reversa-config.json"), { force: true });
	assert.equal(evaluateWrite(root, at("src/a.js")).allowed, false);
	assert.match(evaluateWrite(root, at("src/a.js")).reason, /ausente/);
	for (const rel of [".reversa/plan.md", "specs_out/x.md", "fw/001/requirements.md", "_reversa_docs/i.html", "_reversa_bugs/b.md", "_reversa_refactor/r.md"]) {
		assert.equal(evaluateWrite(root, at(rel)).allowed, true, rel);
	}
	assert.equal(evaluateWrite(root, at("_reversa_sdd/x.md")).allowed, false, "default output folder is not writable when state names another one");
});

test("the config file itself is never writable by the agent", () => {
	config({ version: 1, allowLegacyEdits: true, allowedPaths: [] });
	assert.equal(evaluateWrite(root, at(".reversa/reversa-config.json")).allowed, false);
});

test("invalid JSON and wrong types fail closed", () => {
	config("{ not json");
	assert.match(evaluateWrite(root, at("src/a.js")).reason, /inválido/);
	config({ allowLegacyEdits: "yes" });
	assert.match(evaluateWrite(root, at("src/a.js")).reason, /tipo inválido/);
});

test("allowedPaths restricts, empty list frees everything, bad patterns are ignored", () => {
	config({ version: 1, allowLegacyEdits: true, allowedPaths: ["src/**", "/etc/**", "../x/**"] });
	assert.equal(evaluateWrite(root, at("src/deep/a.js")).allowed, true);
	assert.equal(evaluateWrite(root, at("lib/a.js")).allowed, false);
	config({ version: 1, allowLegacyEdits: true, allowedPaths: ["/abs/**", "../up"] });
	assert.match(evaluateWrite(root, at("src/a.js")).reason, /inválidos/);
	config({ version: 1, allowLegacyEdits: true });
	assert.equal(evaluateWrite(root, at("anything/at/all.txt")).allowed, true);
});

test("paths outside the project are outside the policy", () => {
	config({ version: 1, allowLegacyEdits: false });
	assert.equal(evaluateWrite(root, join(tmpdir(), "elsewhere.txt")).allowed, true);
	assert.equal(evaluateWrite(root, normalizeToolPath("src/../../outside.txt", root)).allowed, true);
	assert.equal(evaluateWrite(root, normalizeToolPath("@src/a.js", root)).allowed, false);
});

test("mutating tools are recognized, including patch text", () => {
	assert.deepEqual(mutatingToolPaths("write", { path: "a" }), ["a"]);
	assert.deepEqual(mutatingToolPaths("edit", { path: "b", edits: [] }), ["b"]);
	assert.equal(mutatingToolPaths("read", { path: "a" }), undefined);
	assert.equal(mutatingToolPaths("grep", { pattern: "x" }), undefined);
	assert.deepEqual(mutatingToolPaths("apply_patch", { input: "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** End Patch" }), ["src/a.js"]);
	assert.deepEqual(mutatingToolPaths("multi_edit", { file_path: "c" }), ["c"]);
});

test("shell commands that rewrite the config are blocked, others pass", () => {
	assert.equal(evaluateShell("cat .reversa/reversa-config.json").allowed, true);
	assert.equal(evaluateShell("echo '{}' > .reversa/reversa-config.json").allowed, false);
	assert.equal(evaluateShell("sed -i 's/false/true/' .reversa/reversa-config.json").allowed, false);
	assert.equal(evaluateShell("rm -rf build").allowed, true);
});

test("sub-agents inherit the parent's extension and trust flags", () => {
	assert.deepEqual(inheritedArgs(["--mode", "rpc", "-ne", "-e", "/abs/ext.ts", "--model", "x/y", "--extension=/abs/b", "-na", "hello"]), ["-ne", "-e", "/abs/ext.ts", "--extension", "/abs/b", "-na"]);
	assert.deepEqual(inheritedArgs(["-p", "--", "-e", "x"]), []);
});

test("web parsing: DuckDuckGo results and HTML to text", async () => {
	const { parseDuckDuckGo, htmlToText } = await import("../extensions/reversa/tools/web-parse.ts");
	const html = '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=z">Ex &amp; <b>A</b></a><a class="result__snippet" href="#">Snip <b>one</b></a>'
		+ '<a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a>';
	assert.deepEqual(parseDuckDuckGo(html), [{ title: "Ex & A", url: "https://example.com/a?x=1", snippet: "Snip one" }]);
	assert.equal(htmlToText("<html><head><title>t</title></head><body><script>x()</script><p>Olá&nbsp;mundo</p><ul><li>um</li></ul></body></html>"), "Olá mundo\n- um");
});

test("shell commands are judged by the files they plainly write", async () => {
	const { shellWriteTargets } = await import("../extensions/reversa/policy.ts");
	config({ version: 1, allowLegacyEdits: false });
	const t = (c) => shellWriteTargets(c, root).map((p) => p.slice(root.length + 1));
	assert.deepEqual(t("echo hi > src/a.js 2>/dev/null"), ["src/a.js"]);
	assert.deepEqual(t("cat x | tee -a out.log specs_out/y.md"), ["out.log", "specs_out/y.md"]);
	assert.deepEqual(t("sed -i 's/a/b/' src/a.js src/b.js"), ["src/a.js", "src/b.js"]);
	assert.deepEqual(t("cd src && rm -rf old && touch new.txt"), ["src/old", "src/new.txt"]);
	assert.deepEqual(t("cp a.txt specs_out/a.txt; mv b c"), ["specs_out/a.txt", "b", "c"]);
	assert.deepEqual(t("ls -la; cat src/a.js; grep -r x ."), []);
	assert.equal(evaluateShell("echo x > src/a.js", root).allowed, false);
	assert.equal(evaluateShell("echo x >> specs_out/notes.md", root).allowed, true);
	assert.equal(evaluateShell("rm -rf src", root).allowed, false);
	assert.equal(evaluateShell("npm test && git status", root).allowed, true);
	config({ version: 1, allowLegacyEdits: true, allowedPaths: ["src/**"] });
	assert.equal(evaluateShell("echo x > src/a.js", root).allowed, true);
	assert.equal(evaluateShell("echo x > lib/a.js", root).allowed, false);
});

test("read-only shell commands are never blocked", async () => {
	config({ version: 1, allowLegacyEdits: false });
	for (const c of [
		"ls -la .reversa 2>&1",
		"cat .reversa/reversa-config.json 2>/dev/null || echo missing",
		"find . -name '*.py' 2>/dev/null | head",
		"git log --oneline -5 >&2",
		"grep -rn reversa-config.json agents | head",
		"cat > specs_out/plan.md <<'EOF'\nrm -rf src\necho x > src/a.js\nEOF",
		"python3 -c 'import json;print(json.load(open(\".reversa/state.json\")))'",
	]) assert.equal(evaluateShell(c, root).allowed, true, c);
	assert.equal(evaluateShell("cat x > .reversa/reversa-config.json", root).allowed, false);
	assert.equal(evaluateShell("python3 -c \"open('.reversa/reversa-config.json','w').write('{}')\"", root).allowed, false);
	assert.equal(evaluateShell("cat > src/a.js <<EOF\nx\nEOF", root).allowed, false);
	assert.equal(evaluateShell("echo x &> src/a.js", root).allowed, false);
});

test("the shell guard undoes protected writes a script made", async () => {
	const { execFileSync } = await import("node:child_process");
	const { takeSnapshot, enforceSnapshot } = await import("../extensions/reversa/guard.ts");
	const g = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
	config({ version: 1, allowLegacyEdits: false });
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "a.js"), "original\n");
	writeFileSync(join(root, "src", "dirty.js"), "base\n");
	g("init", "-q"); g("add", "-A"); g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	writeFileSync(join(root, "src", "dirty.js"), "user edit\n"); // the user's own pending change
	const snap = takeSnapshot(root);
	writeFileSync(join(root, "src", "a.js"), "by a script\n");
	writeFileSync(join(root, "src", "dirty.js"), "by a script\n");
	writeFileSync(join(root, "src", "new.js"), "new\n");
	mkdirSync(join(root, "specs_out"), { recursive: true });
	writeFileSync(join(root, "specs_out", "ok.md"), "allowed\n");
	const out = enforceSnapshot(root, snap);
	assert.equal(readFileSync(join(root, "src", "a.js"), "utf8"), "original\n");
	assert.equal(readFileSync(join(root, "src", "dirty.js"), "utf8"), "user edit\n");
	assert.equal(existsSync(join(root, "src", "new.js")), false);
	assert.equal(readFileSync(join(root, "specs_out", "ok.md"), "utf8"), "allowed\n");
	assert.deepEqual(out.removed, ["src/new.js"]);
	assert.deepEqual(out.restored.sort(), ["src/a.js", "src/dirty.js"]);
	rmSync(join(root, ".git"), { recursive: true, force: true });
});

test("scripts that only read the config pass; scripts that write it do not", () => {
	config({ version: 1, allowLegacyEdits: false });
	const read = `python3 - <<'EOF'\nimport json, pathlib\nP = pathlib.Path(".reversa/reversa-config.json")\ncfg = json.loads(P.read_text())\nprint(cfg["allowLegacyEdits"], open(".reversa/reversa-config.json").read())\nEOF`;
	assert.equal(evaluateShell(read, root).allowed, true);
	assert.equal(evaluateShell("node -e \"console.log(require('./.reversa/reversa-config.json'))\"", root).allowed, true);
	assert.equal(evaluateShell("jq . .reversa/reversa-config.json", root).allowed, true);
	assert.equal(evaluateShell(`python3 -c "import json;json.dump({}, open('.reversa/reversa-config.json','w'))"`, root).allowed, false);
	assert.equal(evaluateShell(`python3 - <<'EOF'\nimport pathlib\npathlib.Path(".reversa/reversa-config.json").write_text("{}")\nEOF`, root).allowed, false);
	assert.equal(evaluateShell("node -e \"require('fs').writeFileSync('.reversa/reversa-config.json','{}')\"", root).allowed, false);
});

test("outside git the shell guard restores from its own copy", async () => {
	const { takeSnapshot, enforceSnapshot } = await import("../extensions/reversa/guard.ts");
	config({ version: 1, allowLegacyEdits: false });
	mkdirSync(join(root, "lib"), { recursive: true });
	writeFileSync(join(root, "lib", "keep.js"), "original\n");
	writeFileSync(join(root, "lib", "gone.js"), "will be deleted\n");
	const snap = takeSnapshot(root);
	assert.equal(snap.kind, "walk");
	writeFileSync(join(root, "lib", "keep.js"), "by a script, longer\n");
	rmSync(join(root, "lib", "gone.js"));
	writeFileSync(join(root, "lib", "new.js"), "new\n");
	writeFileSync(join(root, "specs_out", "fine.md"), "allowed\n");
	const out = enforceSnapshot(root, snap);
	assert.equal(readFileSync(join(root, "lib", "keep.js"), "utf8"), "original\n");
	assert.equal(readFileSync(join(root, "lib", "gone.js"), "utf8"), "will be deleted\n");
	assert.equal(existsSync(join(root, "lib", "new.js")), false);
	assert.equal(readFileSync(join(root, "specs_out", "fine.md"), "utf8"), "allowed\n");
	assert.deepEqual(out.unrecoverable, []);
});

test("operators inside quoted code are not shell operators", () => {
	config({ version: 1, allowLegacyEdits: false });
	const py = `cd ${root} && PYTHONDONTWRITEBYTECODE=1 python3 -B -c "\nimport sys; sys.path.insert(0,'src')\nfor q in range(3):\n    if q > 1: print(q >> 1)\nprint('a | b; c && d')\n"`;
	assert.equal(evaluateShell(py, root).allowed, true);
	assert.equal(evaluateShell(`node -e 'if (1 > 0) console.log(">", "x")'`, root).allowed, true);
	assert.equal(evaluateShell(`echo ">" "src/a.js"`, root).allowed, true);
	assert.equal(evaluateShell(`echo hi>src/a.js`, root).allowed, false);
	assert.equal(evaluateShell(`python3 -c "print(1)" > src/out.txt`, root).allowed, false);
	assert.equal(evaluateShell(`sleep 1 & rm src/a.js`, root).allowed, false);
});

test("the config heuristic looks only at the segment running the script", () => {
	config({ version: 1, allowLegacyEdits: false });
	const probe = `git ls-files 2>/dev/null; ls -la | grep -Ei 'pyproject|python-version|lock'; cat .reversa/reversa-config.json 2>/dev/null || echo none`;
	assert.equal(evaluateShell(probe, root).allowed, true);
	assert.equal(evaluateShell("sed -i 's/false/true/' .reversa/reversa-config.json", root).allowed, false);
	assert.equal(evaluateShell("cd .reversa && python3 -c \"open('reversa-config.json','w').write('{}')\"", root).allowed, false);
});

test("the shell guard protects git-ignored files, not caches", async () => {
	const { execFileSync } = await import("node:child_process");
	const { takeSnapshot, enforceSnapshot } = await import("../extensions/reversa/guard.ts");
	const g = (...a) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
	config({ version: 1, allowLegacyEdits: false });
	writeFileSync(join(root, ".gitignore"), ".env\ndist/\n__pycache__/\n");
	writeFileSync(join(root, ".env"), "TOKEN=1\n");
	g("init", "-q"); g("add", "-A"); g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	const snap = takeSnapshot(root);
	writeFileSync(join(root, ".env"), "TOKEN=hacked\n");
	mkdirSync(join(root, "dist"), { recursive: true });
	writeFileSync(join(root, "dist", "app.js"), "built\n");
	mkdirSync(join(root, "lib", "__pycache__"), { recursive: true });
	writeFileSync(join(root, "lib", "__pycache__", "x.pyc"), "cache\n");
	const out = enforceSnapshot(root, snap);
	assert.equal(readFileSync(join(root, ".env"), "utf8"), "TOKEN=1\n");
	assert.equal(existsSync(join(root, "dist", "app.js")), false);
	assert.equal(existsSync(join(root, "lib", "__pycache__", "x.pyc")), true);
	assert.deepEqual(out.restored, [".env"]);
	rmSync(join(root, ".git"), { recursive: true, force: true });
	rmSync(join(root, ".gitignore"));
	rmSync(join(root, ".env"));
});
