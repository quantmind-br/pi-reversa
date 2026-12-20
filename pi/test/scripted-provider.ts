// Test-only provider: a model that follows a script instead of thinking, so
// the extension's gate, prompt section and command dispatch can be exercised
// end to end without a real model or tokens.
//
// A user message containing `CALL <tool> <json-args>` makes the model issue
// that tool call; any other turn makes it reply with a report of what it saw:
// the last message (head), whether the system prompt carries the <reversa>
// section, and the tool names it was offered.
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function textOf(message: TranscriptContext["messages"][number]): string {
	if (message.role !== "user" && message.role !== "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
}

function stream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream {
	const out = createAssistantMessageEventStream();
	(async () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "pending",
			timestamp: Date.now(),
		};
		const last = context.messages[context.messages.length - 1];
		const lastText = textOf(last);
		out.push({ type: "start", partial: message });
		const call = last.role === "user" ? lastText.match(/CALL (\S+) (\{[\s\S]*\})\s*$/) : null;
		if (call) {
			const toolCall = { type: "toolCall" as const, id: `call_${Date.now()}`, name: call[1], arguments: JSON.parse(call[2]) };
			message.content.push(toolCall);
			out.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			out.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			message.stopReason = "toolUse";
		} else {
			const system = getCurrentSystemPrompt(context.messages);
			const tools = getCurrentTools(context.messages).map((t) => t.name);
			const report = JSON.stringify({
				role: last.role,
				isError: last.role === "toolResult" ? last.isError : undefined,
				head: lastText.slice(0, 400),
				tail: lastText.slice(-200),
				reversaSection: system.includes("<reversa>"),
				policyInPrompt: system.includes("reversa-config.json"),
				tools,
			});
			const block = { type: "text" as const, text: `REPORT ${report}` };
			message.content.push(block);
			out.push({ type: "text_start", contentIndex: 0, partial: message });
			out.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: message });
			out.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
			message.stopReason = "stop";
		}
		if (options?.signal?.aborted) message.stopReason = "aborted";
		out.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
		out.end();
	})();
	return out;
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("scripted", {
		name: "Scripted",
		baseUrl: "http://localhost:0",
		apiKey: "local",
		api: "scripted-api",
		models: [
			{
				id: "script-1",
				name: "Scripted model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 4096,
			},
		],
		streamSimple: stream,
	});
}
