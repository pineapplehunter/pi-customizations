import type { BeforeAgentStartCustomEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { attachTranscript } from "./transcript.ts";

export default function compactActivity(pi: ExtensionAPI) {
	let transcript: ReturnType<typeof attachTranscript>;
	let customPrompt: BeforeAgentStartCustomEvent["message"] | undefined;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		transcript?.detach();
		transcript = attachTranscript(ctx);
	});
	pi.on("session_shutdown", () => {
		transcript?.detach();
		transcript = undefined;
		customPrompt = undefined;
	});
	pi.on("before_agent_start", (event) => {
		customPrompt = transcript && event.messageType === "custom" ? event.message : undefined;
	});
	pi.on("agent_start", () => { transcript?.work(true); });
	pi.on("agent_settled", () => { transcript?.work(false); });
	pi.on("message_start", ({ message }) => {
		// Pi delivers the trigger object itself, followed by any informational custom messages.
		if (message === customPrompt) {
			customPrompt = undefined;
			transcript?.markPrompt();
		} else if (message.role === "user" && (typeof message.content === "string"
			? !message.content : !message.content.some((part) => part.type === "text" && part.text))) {
			transcript?.markPrompt();
		}
	});
	pi.on("message_update", ({ assistantMessageEvent }) => {
		const type = assistantMessageEvent.type;
		transcript?.setThinking(type === "thinking_start" || type === "thinking_delta");
	});
	pi.on("message_end", ({ message }) => {
		if (message.role === "assistant") transcript?.setThinking(false);
	});
	pi.on("tool_execution_start", (event) => {
		if (event.parentToolCallId) transcript?.nestedStart(event.toolCallId, event.parentToolCallId, event.toolName, event.args);
	});
	pi.on("tool_execution_update", (event) => {
		if (event.parentToolCallId) transcript?.nestedResult(event.toolCallId, event.partialResult);
	});
	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) transcript?.nestedResult(event.toolCallId, event.result, event.isError);
	});

	pi.registerCommand("activity", {
		description: "Toggle the latest Activity tree, or /activity <row number> for one detail",
		handler: async (args, ctx) => {
			const activity = transcript?.latest();
			if (!activity) return ctx.ui.notify("No Activity to expand", "info");
			const index = args.trim();
			if (!index) activity.toggle();
			else if (!/^\d+$/.test(index) || !activity.toggleDetail(Number(index))) {
				ctx.ui.notify("Usage: /activity [row number]", "info");
			}
		},
	});
}
