# Reversa for pi

The Reversa npm package is also a [pi](https://pi.dev) package. Installed in pi, it brings every Reversa agent and every `npx reversa` command into the pi session, and it enforces the legacy-edit policy on pi's tools.

## Install

```bash
pi install npm:pi-reversa                            # user scope, every project
pi install -l npm:pi-reversa                         # this project only (.pi/settings.json)
pi install git:github.com/quantmind-br/pi-reversa    # straight from the repository
pi -e npm:pi-reversa                                 # one run, nothing saved
```

Then, inside the legacy project:

```
/reversa-install     # creates .reversa/ (the pi version of `npx reversa install`)
/reversa             # starts the discovery
```

`pi update` brings a new Reversa version; run `/reload` and then `/reversa-update` to refresh the project files.

## What it registers

### The agents

All 78 skills in `agents/` (the Reversa teams and Impeccable) load as pi skills, and each one also gets a slash command with its own name: `/reversa`, `/reversa-autonomous`, `/reversa-new`, `/reversa-forward`, `/reversa-forward-autonomous`, `/reversa-migrate`, `/reversa-docs`, `/reversa-debugger`, `/reversa-refactor`, `/reversa-pricing`, `/impeccable`, and every specialist. Arguments pass through: `/reversa-new expresso "an idea"`.

As in the engines without slash commands, a message that starts with an agent name also activates it: `reversa`, `reversa-forward new login feature`. `/skill:reversa` works too.

### The CLI as pi commands

| pi command | CLI equivalent | Notes |
|---|---|---|
| `/reversa-help` | `npx reversa --help` | Lists the commands and the main flows. |
| `/reversa-install` | `npx reversa install` | Asks the same questions with pi dialogs. `--yes` takes the defaults; `project=`, `user=`, `chat=`, `doc=`, `output=`, `git=commit\|gitignore`, `answers=chat\|file`, `engines=claude-code,codex` set answers. Pi itself needs no skill copies or entry file. |
| `/reversa-status` | `npx reversa status` | Also shows the effective legacy-edit policy. |
| `/reversa-update` | `npx reversa update` | Refreshes the project files to this package's version and keeps files you modified (SHA-256 manifest). `--yes` skips the confirmation, `--force` reapplies at the same version. |
| `/reversa-add-engine` | `npx reversa add-engine` | Copies the skills and writes the entry file for other engines, for teammates on Claude Code, Codex, Cursor and the rest. Engine ids can be passed as arguments. |
| `/reversa-uninstall` | `npx reversa uninstall` | Removes only what Reversa created. Asks you to type `remove`; without a UI pass `--confirm=remove` (and `--remove-output` to drop the specs folder). |
| `/reversa-export-diagrams` | `npx reversa export-diagrams` | `--format=svg\|png --output=<folder>`, needs `@mermaid-js/mermaid-cli`. |

The footer shows the Reversa phase and whether the legacy is locked (🔒) or open (🔓) for edits.

### The legacy-edit policy, enforced

In the other engines the rule lives in the entry file, and only Claude Code can enforce it with an optional hook. In pi the extension puts the rule in the system prompt and blocks the forbidden writes before they run:

- `write`, `edit` and any other tool that writes files (`*write*`, `*edit*`, `apply_patch`...) outside `.reversa/`, the output folder, `_reversa_forward/`, `_reversa_docs/`, `_reversa_bugs/` and `_reversa_refactor/`, unless `.reversa/reversa-config.json` allows it (`allowLegacyEdits` plus `allowedPaths` globs). A missing or invalid config blocks (fail closed).
- Any write to `.reversa/reversa-config.json`: that file changes only by your hand.
- Shell commands, in two layers. Before a command runs, the files it plainly writes are judged like tool writes: redirections (`>`, `>>`, `&>`), `tee`, `sed -i` / `perl -i`, `cp` / `mv` / `install` / `ln` destinations, `rm` / `touch` / `mkdir` / `truncate` operands and `dd of=`, following `cd` (heredoc bodies and `2>&1` are not writes, so read-only commands pass). After it runs, the guard compares the protected files with their state before the command, so writes made by programs and scripts are caught too. In a git work tree it restores them: a clean file from HEAD, a file with pending changes from a copy taken before the command, and a new untracked file is removed. The tool result then reports the files as an error. Git-ignored files are protected the same way, from the pre-command copy; caches (`__pycache__`, `node_modules`, ...) are out of scope. Outside git the guard keeps its own copy of the protected files (up to 64 MiB) and restores them the same way; past that size it only reports the changed files.
- Set `REVERSA_GATE_LOG=<file>` to append every refusal and every undone write (sub-agents included) to that file as JSON lines.

The gate applies only in projects that have `.reversa/`. `pi --reversa-no-gate` turns the blocking off for one run; the rule then holds by instruction only.

### Tools the skills expect from the engine

| Tool | Role |
|---|---|
| `reversa_ask` | The interactive menu the skills ask for ("the engine's interactive menu", `AskUserQuestion` in Claude Code): one question, options with descriptions, a final free-text "Outro", optional multi-select. Works in the TUI and over RPC; in print mode it tells the model to ask in the chat. |
| `reversa_web_search` / `reversa_web_fetch` | Web search and page reading (`WebSearch` / `WebFetch` in Claude Code), which pi does not have built in, for `reversa-pricing-research`. Search sends the query to DuckDuckGo's HTML endpoint, no API key; fetch reads one http(s) URL and returns its text, truncated to 50 KB. `pi --reversa-no-web` turns both off, and the skill then follows its no-search fallback. |
| `reversa_subagent` | Isolated sub-agents for the skills that allow them (depth-inspection lenses, debugger-debate roles and judge, Impeccable's critique assessments). Up to 8 tasks per call, 4 at a time, each a separate `pi -p` process that inherits the parent's extensions, model and thinking level, so the policy gate holds inside them too. Sub-agents cannot ask questions. |



## Using the CLI with pi instead

`npx reversa install` also lists **Pi** as an engine. That route copies the skills into `.agents/skills/` (which pi reads natively) and writes `AGENTS.md`; activation is then `reversa` or `/skill:reversa`, without the commands, tools and gate described above.

See [PARITY.md](PARITY.md) for how each Reversa feature maps to pi and how it was checked.

## Development

```bash
node --test pi/test/*.test.mjs   # policy gate and helpers (Node 22.18+)
node pi/test/e2e.mjs        # the whole package over pi's RPC mode, with a scripted test model
pi -e . --offline           # run pi with the working copy
```

`pi/test/scripted-provider.ts` is a test-only model that issues the tool calls a test asks for, so the end-to-end test spends no tokens and needs no network.

What the extension can access: it reads and writes files only in the current project (`.reversa/` and the files the CLI commands create or remove), calls the npm registry once in `/reversa-update` to check for a newer version, sends search queries to DuckDuckGo and fetches pages when the model calls the web tools, runs `mmdc` in `/reversa-export-diagrams`, and starts `pi` sub-processes in `reversa_subagent`.
