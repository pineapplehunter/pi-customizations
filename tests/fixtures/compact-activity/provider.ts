// A scripted model and gated read tool; no model request ever leaves this process.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createReadToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompletionDetails } from "../../../extensions/pueue-tool/hooks.ts";

export default function (pi: ExtensionAPI) {
	const fake = fauxProvider({
		provider: "activity-smoke", models: [{ id: "activity-smoke-script", reasoning: true }],
		tokensPerSecond: 150,
	});
	pi.registerProvider(fake.provider);
	pi.registerCommand("smoke-loop", {
		handler: async () => {
			pi.sendMessage({ customType: "loop-prompt", content: "SMOKE_LOOP_PROMPT", display: true }, { triggerTurn: true });
		},
	});
	// Drive Pi's three real delivery paths without requiring a daemon or timing a callback.
	pi.registerCommand("smoke-jobs", {
		handler: async () => {
			function notice(startsTurn: boolean, ...jobs: NonNullable<CompletionDetails["activity"]>["jobs"]) {
				const content = jobs.map((job) => job.detail).join("\n\n");
				return {
					customType: "pueue-completion", display: true, content,
					details: { queue: "/not-a-queue", keys: jobs.map((job) => String(job.id)), summary: content, activity: { startsTurn, jobs } },
				};
			}
			const first = notice(true, { id: 4, label: "prepare", failed: false, detail: "Prepared" });
			const batch = notice(true,
				{ id: 5, label: "compact-activity-review", failed: false, detail: "Read ` report.md `." },
				{ id: 6, label: "npm test", failed: true, detail: "Working directory: ` /fixture `.  \nInspect ` pueue log 6 `." });
			const steer = notice(false, { id: 7, label: "compile", failed: false, detail: "Compiled" });
			const settle = notice(false, { id: 8, label: "check", failed: false, detail: "Checked" });
			const send = (message: typeof first) => pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
			const next = pi.on("agent_settled", () => { next(); send(batch); });
			fake.setResponses([
				fauxAssistantMessage("SMOKE_FIRST"),
				fauxAssistantMessage([fauxThinking("Batch"), fauxToolCall("read", { path: "fast-smoke.txt" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("SMOKE_BATCH"),
				() => {
					send(steer);
					return fauxAssistantMessage(fauxToolCall("codemode", {
						code: 'await tools.read({path:"fast-smoke.txt"}); throw new Error("SMOKE_WRAPPER");',
					}), { stopReason: "toolUse" });
				},
				() => {
					const off = pi.on("agent_before_settle", () => {
						off();
						return { entries: [{ type: "custom_message", ...settle }], continue: true };
					});
					return fauxAssistantMessage("SMOKE_STEER");
				},
				(context) => {
					const users = context.messages.filter((message) => message.role === "user");
					assert.deepEqual(users.map((user) => user.content), [first.content, batch.content, "SMOKE_BUSY", steer.content, settle.content]
						.map((text) => [{ type: "text", text }]));
					assert(users.every((user) => !("details" in user)));
					return fauxAssistantMessage("SMOKE_SETTLE");
				},
			]);
			send(first);
		},
	});
	pi.registerCommand("smoke-legacy", {
		handler: async () => {
			pi.sendMessage({ customType: "pueue-completion", content: "LEGACY_NOTICE", display: true });
			pi.sendMessage({ customType: "pueue-completion", content: "BAD_NOTICE", display: true,
				details: { keys: ["x"], activity: { startsTurn: false, jobs: [null] } } });
		},
	});
	let label = "OLD";
	fake.setResponses([
		(context) => {
			const user = context.messages.findLast((message) => message.role === "user");
			label = JSON.stringify(user?.content)?.includes("SMOKE_NEW_PROMPT") ? "NEW" : "OLD";
			const direct = label === "OLD" ? [
				fauxToolCall("edit", { path: "edit-smoke.ts", edits: [{
					oldText: '    const changed = "DIRECT_OLD";',
					newText: '    const changed = "DIRECT_NEW";\n    const extra = true;',
				}] }),
				fauxToolCall("read", { path: "read-smoke.ts", offset: 2, limit: 2 }),
				fauxToolCall("write", { path: "write-smoke.ts", content: "function write() {\n    return WRITE_CONTENT;\n}\n" }),
			] : [];
			return fauxAssistantMessage([
				fauxThinking(`**SMOKE_${label}_THINKING**`),
				fauxText(`SMOKE_${label}_BEFORE`),
				fauxToolCall("codemode", {
					code: 'await Promise.allSettled([tools.read({path:"fast-smoke.txt"}), tools.read({path:"slow-smoke.txt"})]);'
						+ (label === "OLD" ? ' return "SMOKE_SCRIPT_RESULT";' : ""),
				}),
				...direct,
			], { stopReason: "toolUse" });
		},
		() => label === "OLD" ? fauxAssistantMessage("SMOKE_OLD_AFTER") : fauxAssistantMessage([
			fauxThinking("SMOKE_TOOL_ONLY_THINKING"),
			fauxToolCall("codemode", {
				code: 'await tools.edit({path:"nested-edit.ts", edits:[{oldText:"NESTED_OLD",newText:"NESTED_NEW"}]});',
			}),
		], { stopReason: "toolUse" }),
		async (_context, options) => {
			while (!existsSync("prose.release")) await delay(20, undefined, { signal: options?.signal });
			// Leave observable time between the first visible text and settlement.
			return fauxAssistantMessage("SMOKE_NEW_AFTER " + "streaming ".repeat(30) + "SMOKE_NEW_END");
		},
		fauxAssistantMessage(fauxToolCall("read", { path: "fast-smoke.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxThinking("SMOKE_QUIET_THINKING")),
		fauxAssistantMessage([fauxThinking("SMOKE_THINK_ONLY"), fauxText("SMOKE_LAST_AFTER")]),
		fauxAssistantMessage([
			fauxToolCall("codemode", {
				code: 'await tools.write({path:"nested-write.txt",content:"WRITE_ONE\\nWRITE_TWO"});'
					+ ' text("q".repeat(7000)); throw new Error("SMOKE_SCRIPT_FAILURE");',
			}),
			fauxToolCall("codemode", {
				code: '// @options: {"timeout_ms":1000}\nawait tools.read({path:"cancel-smoke.txt"});',
			}),
		], { stopReason: "toolUse" }),
		fauxAssistantMessage("SMOKE_LOOP_AFTER"),
		fauxAssistantMessage("SMOKE_PLAIN_ANSWER"),
	]);

	const read = createReadToolDefinition(process.cwd());
	pi.registerTool({
		...read,
		async execute(id, args, signal, onUpdate, ctx) {
			const { path } = args;
			if (path === "read-smoke.ts") return read.execute(id, args, signal, onUpdate, ctx);
			if (!["fast-smoke.txt", "slow-smoke.txt", "cancel-smoke.txt"].includes(path)) throw new Error("Unexpected fixture path");
			while (!existsSync(path + ".release")) await delay(20, undefined, { signal });
			if (path === "slow-smoke.txt") throw new Error("SMOKE_SLOW_ERROR");
			return { content: [{ type: "text", text: "SMOKE_FAST_RAW_RESULT" }], details: undefined };
		},
	});
}
