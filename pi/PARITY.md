# Reversa on pi: feature parity

How each Reversa feature is delivered in pi, and how it was checked.

| Reversa feature | In Claude Code / other engines | In pi | Checked by |
|---|---|---|---|
| 78 skills (agents) | Copied to the engine's skills folder | Served from the package (`pi.skills`), nothing copied | e2e: all 78 dispatch from their slash command; real model: every skill run |
| Slash activation (`/reversa`, `/reversa-forward ...`) | Engine slash commands | One pi command per skill; bare name (`reversa-forward ...`) also works | e2e, TUI smoke test, print mode (`pi -p`) |
| `npx reversa install` | CLI with inquirer | `/reversa-install` (interactive, or `--yes key=value`) | e2e, TUI, real model |
| `status`, `update`, `add-engine`, `uninstall`, `export-diagrams` | CLI | `/reversa-status`, `/reversa-update`, `/reversa-add-engine`, `/reversa-uninstall`, `/reversa-export-diagrams` | e2e |
| Pi as an engine of the CLI | n/a | `npx reversa install` offers Pi (`AGENTS.md`, `.agents/skills`) | `npm run verify` |
| Non-destructive rule in the entry file | `CLAUDE.md`, `AGENTS.md`, ... | Injected in the system prompt each turn | e2e (`policyInPrompt`) |
| Legacy-edit policy hook (`reversa-config.json`) | PreToolUse hook on Write/Edit/MultiEdit/NotebookEdit | `tool_call` gate on every mutating tool, plus shell commands before (named targets) and after (restore of protected files) | unit tests, e2e, real-model runs |
| `AskUserQuestion` menus | Built-in tool | `reversa_ask` (options, descriptions, free text, multi-select) | e2e, TUI |
| Sub-agents (Task / Agent) | Built-in tool | `reversa_subagent` (isolated `pi -p` processes, parallel) | e2e, real model |
| `WebSearch` / `WebFetch` | Built-in tools | `reversa_web_search`, `reversa_web_fetch` | unit tests, real model |
| Impeccable credit notice | Printed by the CLI | Printed by `/reversa-install` and `/reversa-update` | e2e |

## Real-model evidence

All 78 skills were run with a real model (claude-haiku-5-5) on a sample legacy project, first on a clean copy and again with each skill's prerequisites in place. The team flows were also driven end to end with `test/real-flow.mjs`: discovery, docs, migrate, forward, debugger, refactor, pricing, brainstorm, new and impeccable. Each run's outcome was then checked from its git state, not from the model's report:

- 152 runs, covering every skill; skills that first stopped at a missing prerequisite or declined an overwrite were run again with it in place and wrote their artifacts. Every run exited 0 except one, which hit the time limit and was run again.
- No run changed a path that its own policy forbids.
- Where a run produced code, the produced tests pass.
- Legacy code changed only in copies whose policy allowed `src/**` and `tests/**`.
- On a real public front-end (`mdn/beginner-html-site-styled`), `/impeccable init` wrote `PRODUCT.md` and `DESIGN.md`, and `/impeccable audit` fixed its four P1 findings in `index.html` and `styles/style.css` (score 10 to 13/20), with no gate refusals.

Bugs found by these runs and fixed:

- Print-mode dispatch of skill commands.
- Three false positives of the shell gate (fd duplication, quoted multi-line code, the config heuristic).
- `_reversa_n8n/` missing from the writable folders, which affected every engine.

## Known limits

- The shell guard leaves caches alone (`__pycache__`, `node_modules`, `.venv`, ...). Git-ignored files are protected from a copy taken before each command.
- The pre-command copy holds up to 64 MiB (8 MiB per file). A larger file that a command changes is reported, not restored.
- Without a UI (`pi -p`, JSON mode), `reversa_ask` tells the model to ask in the chat with a numbered menu.
