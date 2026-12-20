// reversa_ask: the interactive menu the Reversa skills call "the engine's
// interactive menu" (AskUserQuestion in Claude Code). Built on ctx.ui.select /
// ctx.ui.input, so it works in the TUI and over RPC.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const OTHER = "Outro (digitar a resposta)";
const DONE = "✓ Concluir seleção";

interface AskDetails {
	question: string;
	answers: string[];
	custom: boolean;
	cancelled: boolean;
}

const params = Type.Object({
	question: Type.String({ description: "The question, in the user's chat language" }),
	header: Type.Optional(Type.String({ description: "Short label shown above the question (for example the agent or step name)" })),
	options: Type.Array(
		Type.Object({
			label: Type.String({ description: "Option label" }),
			description: Type.Optional(Type.String({ description: "One line explaining the option" })),
		}),
		{ description: "Choices. Empty list asks for free text only." },
	),
	multiSelect: Type.Optional(Type.Boolean({ description: "Let the user pick several options (default false)" })),
	allowOther: Type.Optional(Type.Boolean({ description: "Add a final free-text 'Outro' option (default true)" })),
});

export function registerAskTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "reversa_ask",
		label: "Reversa: pergunta",
		description:
			"Ask the user one question with a menu of options (label + description), an optional final free-text 'Outro' option, and optional multi-select. Returns the chosen label(s) or the typed text. This is pi's equivalent of AskUserQuestion / the engine's interactive menu in the Reversa skills.",
		promptSnippet: "reversa_ask: interactive menu for questions to the user (pi's AskUserQuestion)",
		promptGuidelines: [
			"Use reversa_ask whenever a Reversa skill says to use the engine's interactive menu or AskUserQuestion; ask one question per call and wait for its answer.",
			"When reversa_ask reports that no UI is available, ask the same question in the chat as a numbered menu instead.",
		],
		parameters: params,
		executionMode: "sequential",
		async execute(_id, input, signal, _onUpdate, ctx) {
			const details: AskDetails = { question: input.question, answers: [], custom: false, cancelled: false };
			if (!ctx.hasUI) {
				return {
					content: [{ type: "text", text: "No interactive UI in this session (print/JSON mode). Ask the question in the chat as a numbered menu, with a final 'Outro' option." }],
					details: { ...details, cancelled: true },
				};
			}
			const title = input.header ? `${input.header}\n${input.question}` : input.question;
			const allowOther = input.allowOther !== false;
			const labels = input.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`);
			const pickLabel = (shown: string) => input.options[labels.indexOf(shown)]?.label ?? shown;

			const askText = async (): Promise<string | undefined> => {
				const text = await ctx.ui.input(title, "Digite sua resposta", { signal });
				return text?.trim() ? text.trim() : undefined;
			};

			if (labels.length === 0) {
				const text = await askText();
				if (!text) return cancelled(details);
				return answered({ ...details, answers: [text], custom: true });
			}

			if (!input.multiSelect) {
				const choice = await ctx.ui.select(title, allowOther ? [...labels, OTHER] : labels, { signal });
				if (choice === undefined) return cancelled(details);
				if (choice === OTHER) {
					const text = await askText();
					if (!text) return cancelled(details);
					return answered({ ...details, answers: [text], custom: true });
				}
				return answered({ ...details, answers: [pickLabel(choice)] });
			}

			const chosen: string[] = [];
			let custom = false;
			for (;;) {
				const remaining = labels.filter((l) => !chosen.includes(pickLabel(l)));
				const menu = [...(chosen.length ? [DONE] : []), ...remaining, ...(allowOther ? [OTHER] : [])];
				const suffix = chosen.length ? `\nSelecionado: ${chosen.join(", ")}` : "";
				const choice = await ctx.ui.select(`${title}${suffix}`, menu, { signal });
				if (choice === undefined) {
					if (chosen.length === 0) return cancelled(details);
					break;
				}
				if (choice === DONE) break;
				if (choice === OTHER) {
					const text = await askText();
					if (text) {
						chosen.push(text);
						custom = true;
					}
					continue;
				}
				chosen.push(pickLabel(choice));
				if (remaining.length === 1 && !allowOther) break;
			}
			return answered({ ...details, answers: chosen, custom });
		},
	});
}

function cancelled(details: AskDetails) {
	return {
		content: [{ type: "text" as const, text: "The user dismissed the question without answering. Do not assume an answer: ask again in the chat or stop." }],
		details: { ...details, cancelled: true },
	};
}

function answered(details: AskDetails) {
	const text = details.custom && details.answers.length === 1 ? `User wrote: ${details.answers[0]}` : `User selected: ${details.answers.join(" | ")}`;
	return { content: [{ type: "text" as const, text }], details };
}
