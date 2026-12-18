import type { AssistantMessage, NestedToolCalls } from "@earendil-works/pi-ai";
import { CustomEditor, type BeforeAgentStartCustomEvent, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, isKeyRepeat, type Component, type Container, type TUI } from "@earendil-works/pi-tui";
import type { CompletionDetails } from "../pueue-tool/hooks.ts";
import { filePath, filePreview, type FilePreview } from "./file-preview.ts";
import { Activity, FRAME_COUNT, outputPreview, preview, type Output, type Row, type Status } from "./view.ts";

// Private Pi 1.10.0 UI adapter. The transcript probe is inspired by pi-compact-tools.
// Do not edit native messages, rebuild them, or detach native components from Pi's event flow.
type Branch = Container & { children: Node[] };
type Node = Component & { children?: Node[] };
type Assistant = Node & { lastMessage?: AssistantMessage; contentContainer: Branch; messageId?: string; hideThinkingBlock: boolean };
type Custom = Node & { messageId?: string; message?: BeforeAgentStartCustomEvent["message"] };
type CallDetails = { id: string; name: string; status: string; args?: string; error?: string };
type ToolResult = { content?: Output; isError?: boolean; nestedCalls?: NestedToolCalls; details?: unknown };
type Tool = Node & {
	toolCallId: string;
	toolName: string;
	args?: unknown;
	isPartial: boolean;
	executionStarted: boolean;
	result?: ToolResult;
};
type Nested = { row: Row; output?: string; root: Tool };
type Group = { activity: Activity; rows: Row[]; insertAt: number; prose?: Assistant };

const name = (node: Node | undefined) => node?.constructor.name;
const isTool = (node: Node): node is Tool => name(node) === "ToolExecutionComponent";
const isAssistant = (node: Node): node is Assistant => name(node) === "AssistantMessageComponent";
const isThinkingRegion = (node: Node | undefined) => name(node) === "MouseRegion";

function promptBoundary(node: Custom) {
	const kind = name(node);
	// Replay lacks the live trigger flag. /loop always uses its message as a prompt.
	if (kind === "CustomMessageComponent") return !!node.messageId && node.message?.customType === "loop-prompt";
	return kind === "UserMessageComponent" || kind === "SkillInvocationMessageComponent";
}

// Only replace a whole native notice. Old sessions, partial batches and unknown
// formats stay visible; neither the queue nor the Markdown is a source of job data.
function completion(node: Custom) {
	const message = node.message;
	if (message?.customType !== "pueue-completion" || message.display !== true || typeof message.content !== "string") return;
	const details = message.details as CompletionDetails | undefined;
	const batch = details?.activity;
	const keys = details?.keys;
	if (typeof batch?.startsTurn !== "boolean" || !Array.isArray(batch.jobs) || !batch.jobs.length
		|| !Array.isArray(keys) || keys.length !== batch.jobs.length || new Set(keys).size !== keys.length) return;
	const rows: Row[] = [];
	for (const [i, job] of batch.jobs.entries()) {
		if (!Number.isSafeInteger(job?.id) || job.id < 0 || typeof keys[i] !== "string" || !keys[i]
			|| typeof job.failed !== "boolean" || typeof job.label !== "string" || typeof job.detail !== "string") return;
		const label = preview(job.label).replace(/\s+/g, " ");
		if (!label || !preview(job.detail)) return;
		rows.push({
			id: `pueue:${node.messageId ?? message.timestamp}:${keys[i]}`, name: `(pueue) #${job.id} ${label}`,
			status: job.failed ? "error" : "ok", job: job.detail,
		});
	}
	// The optional batch-wide processing hint comes after all of the per-job blocks.
	const hint = batch.hint ?? "";
	if (typeof hint !== "string" || message.content !== batch.jobs.map((job) => job.detail).join("\n\n") + hint) return;
	// Live triggers already have a marker. Replayed components carry the session entry ID.
	return { rows, boundary: !!node.messageId && batch.startsTurn };
}

const WIDGET_KEY = "compact-activity-probe";
// Pi's native codemode renderer recognizes this standalone first content block as metadata.
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

function scriptFailure(content: Output = []) {
	const first = content[0];
	if (first?.type !== "text" || SCRIPT_HEADER.exec(first.text)?.[1] !== "failed") return outputPreview(content);
	// Pi joins stdout and its final error into one block. Move only that generated
	// segment ahead of stdout, before either the character or row limit is applied.
	const output = content.slice(1);
	const i = output.findLastIndex((block) => block.type === "text" && /(?:^|\n)Script error:\n/.test(block.text));
	const block = output[i];
	if (block?.type !== "text") return outputPreview(content);
	const start = block.text.lastIndexOf("\nScript error:\n") + 1;
	const error = block.text.slice(start);
	if (!/\n\n(?:No tool calls were made\.|Tool calls made before the failure \(they are not undone\): )/.test(error)) {
		return outputPreview(content);
	}
	output[i] = { type: "text", text: block.text.slice(0, start) };
	output.unshift({ type: "text", text: error });
	return outputPreview(output);
}

function findChat(tui: TUI): Branch | undefined {
	const document = (tui as TUI & Branch).children?.[0];
	const regions = document?.children;
	const chat = regions?.[2];
	if (regions?.length === 3 && name(chat) === "Container" && Array.isArray(chat?.children)) return chat as Branch;
}

function status(value: string, running: boolean): Status {
	if (value === "ok") return "ok";
	if (value === "error" || value === "cancelled") return "error";
	return running ? "running" : "unfinished";
}

// At timeout a native child can already have an abort error or still be
// unfinished while codemode only saved P/? (cancelled). Deferred lookups
// that failed before dispatch have an error of their own and no native row.
function mergeCancellations(parent: string, calls: CallDetails[], children: Map<string, Row>) {
	const cancelled = calls.filter((call) =>
		call?.id === `${parent}/?` && call.status === "cancelled" && call.error === undefined);
	if (!cancelled.length) return;
	const bound = new Set(calls.map((call) => call?.id));
	const merged = new Set<CallDetails>();
	const candidates = [...children.values()].filter((row) =>
		!bound.has(row.id) && row.id.slice(0, row.id.lastIndexOf("/")) === parent);
	// Prefer argument matches, then start order when Pi omitted arguments.
	candidates.sort((a, b) => Number(a.args === undefined) - Number(b.args === undefined));
	for (const row of candidates) {
		const args = JSON.stringify(row.args);
		const index = cancelled.findIndex((call) => {
			if (call.name !== row.name) return false;
			if (!args || !call.args) return true;
			// Codemode keeps a JSON prefix for long arguments.
			return call.args.endsWith("...") ? args.startsWith(call.args.slice(0, -3)) : args === call.args;
		});
		if (index < 0) continue;
		const [call] = cancelled.splice(index, 1);
		merged.add(call);
		row.args ??= call.args;
		if (row.status === "unfinished") row.status = "error";
	}
	return merged;
}

function toolRows(tool: Tool, live: Map<string, Nested> | undefined, busy: boolean, files: WeakMap<object, FilePreview | undefined>): Row[] {
	const running = busy && tool.executionStarted && tool.isPartial;
	const result = tool.result;
	const row: Row = {
		id: tool.toolCallId, name: tool.toolName, args: tool.args,
		status: running ? "running" : result && !tool.isPartial ? result.isError ? "error" : "ok" : "unfinished",
		body: () => outputPreview(result?.content),
	};
	if (row.name !== "codemode") {
		if (result && row.status === "ok") {
			if (!files.has(result)) files.set(result, filePreview(row.name, row.args, result.content, result.details));
			row.file = files.get(result);
		}
		return [row];
	}

	if (row.status === "error") row.body = () => scriptFailure(result?.content);
	const children = new Map<string, Row>();
	for (const [id, child] of live ?? []) {
		children.set(id, { ...child.row, status: child.row.status === "running" && !running ? "unfinished" : child.row.status });
	}
	for (const child of result?.nestedCalls?.calls ?? []) {
		if (children.has(child.id)) continue;
		if (child.name === "write" && child.status === "ok" && child.arguments && !files.has(child)) {
			files.set(child, filePreview(child.name, child.arguments, undefined, undefined));
		}
		children.set(child.id, {
			id: child.id, name: child.name, args: child.arguments, nested: true, file: files.get(child),
			status: status(child.status, false), body: () => preview(child.error ?? ""),
		});
	}
	const calls = (result?.details as { calls?: CallDetails[] } | undefined)?.calls;
	if (Array.isArray(calls)) {
		const merged = mergeCancellations(row.id, calls, children);
		for (const [i, child] of calls.entries()) {
			if (typeof child?.id !== "string" || typeof child.name !== "string") continue;
			const provisional = child.id === `${row.id}/?`;
			if (provisional && (child.status === "running" || merged?.has(child))) continue;
			const id = provisional ? `${child.id}:${i}` : child.id;
			const previous = children.get(id);
			children.set(id, {
				id, name: previous?.name ?? child.name, args: previous?.args ?? child.args, nested: true,
				status: previous?.status ?? status(child.status, child.status === "running" && running),
				file: previous?.file,
				body: () => previous?.body?.() || preview(child.error ?? ""),
			});
		}
	}
	if (!children.size) return [row];
	const rows = [...children.values()];
	if (row.status === "error" || (running && !rows.some((child) => child.status === "running"))) {
		// Count a failed script itself only if no completed child represents the call.
		rows.push({ ...row, scriptNotice: rows.some((child) => child.status === "ok" || child.status === "error") });
	} else if (row.status === "ok" && result?.content) {
		const [first] = result.content;
		const output = first?.type === "text" && SCRIPT_HEADER.exec(first.text)?.[1] === "completed"
			? result.content.slice(1) : result.content;
		if (output.some((block) => block.type === "image" || block.text.trim())) {
			rows.push({ id: row.id, name: "codemode output", status: "ok", scriptNotice: true, body: () => outputPreview(output) });
		}
	}
	return rows;
}

function appendThinking(rows: Row[], message: AssistantMessage | undefined, round: number) {
	let block: string[] = [];
	const flush = (index: number) => {
		if (!block.length) return;
		const parts = block;
		rows.push({ id: `thinking:${round}:${index}`, name: "Thinking summary", summary: () => parts.join("\n\n") });
		block = [];
	};
	for (const [i, part] of (message?.content ?? []).entries()) {
		if (part.type !== "thinking") flush(i);
		else if (!part.redacted && part.thinking.trim()) block.push(part.thinking);
	}
	flush(message?.content.length ?? 0);
}

export function attachTranscript(ctx: ExtensionContext) {
	if (typeof ctx.ui.setWorkingVisible !== "function" || typeof ctx.ui.onTerminalInput !== "function") return;
	let tui: TUI | undefined;
	let theme: Theme | undefined;
	let chat: Branch | undefined;
	try {
		ctx.ui.setWidget(WIDGET_KEY, (ui, palette) => {
			tui = ui;
			theme = palette;
			chat = findChat(ui);
			return { render: () => [], invalidate() {} };
		});
	} finally {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	}
	if (!chat || !tui || !theme) return;
	const transcript = chat;
	const palette = theme;
	// Pi 1.10's TuiBase exposes focus on both renderers, but the TUI interface omits it.
	const ui = tui as TUI & { getFocusedComponent(): Component | null };
	if (typeof ui.getFocusedComponent !== "function" || typeof ui.hasOverlay !== "function") return;
	const repaint = () => ui.requestRender();
	const states = new WeakMap<Node, Activity>();
	const savedBoundaries = new WeakMap<Node, string | null>();
	const completions = new WeakMap<Node, ReturnType<typeof completion>>();
	const childrenByRoot = new WeakMap<Tool, Map<string, Nested>>();
	const files = new WeakMap<object, FilePreview | undefined>();
	// Only for routing subsequent nested events to their codemode ancestor during the run.
	const nestedById = new Map<string, Nested>();
	let latest: Activity | undefined;
	let busy = false;
	let thinking = false;
	let unsubscribe: (() => void) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let frame = 0;
	let attached = true;
	const markers = new WeakSet<Node>();

	function state(key: Node) {
		let current = states.get(key);
		if (!current) states.set(key, current = new Activity(palette, repaint, () => ui.terminal.rows));
		return current;
	}

	function userId(node: Node & { messageId?: string }) {
		if (!node.messageId) return;
		const cached = savedBoundaries.get(node);
		if (cached !== undefined) return cached;
		let entry = ctx.sessionManager.getEntry(node.messageId);
		while (entry && !(entry.type === "message" && entry.message.role === "user")) {
			entry = entry.parentId ? ctx.sessionManager.getEntry(entry.parentId) : undefined;
		}
		const id = entry?.id ?? null;
		savedBoundaries.set(node, id);
		return id;
	}

	const originalRender = transcript.render;
	const ownRender = Object.getOwnPropertyDescriptor(transcript, "render");
	function render(width: number) {
		if (!attached) return originalRender.call(transcript, width);
		const original = transcript.children;
		const projected: Node[] = [];
		const restore: Array<() => void> = [];
		let group: Group | undefined;
		let anchor: Node | undefined;
		// null: saved turn before the first user prompt. undefined: no replay evidence yet.
		let savedUser: string | null | undefined;
		let round = 0;
		latest = undefined;
		const finish = (atTail = false) => {
			if (!group) return;
			const { activity, rows, insertAt, prose } = group;
			group = undefined;
			const working = atTail && busy;
			// Keep the latency pulse, but don't add an empty tree to a text-only answer.
			if (!rows.length && (!working || prose)) return;
			activity.rows = rows;
			activity.busy = working;
			activity.thinking = working && thinking;
			activity.frame = frame;
			// Prose releases the reserved rows without changing where Activity is inserted.
			activity.setLayoutAnchor(atTail ? prose ?? activity : undefined);
			projected.splice(insertAt, 0, activity);
			latest = activity;
		};
		const ensureGroup = (key: Node) => group ??= { activity: state(anchor ?? key), rows: [], insertAt: projected.length };
		try {
			for (const node of original) {
				if (name(node) === "CustomMessageComponent" && !completions.has(node)) completions.set(node, completion(node));
				const batch = completions.get(node);
				if (markers.has(node) || promptBoundary(node) || batch?.boundary) {
					finish();
					anchor = node;
					savedUser = undefined;
					round = 0;
				} else if (batch || isAssistant(node)) {
					const id = userId(node);
					// Saved image-only prompts have no native user component to split on.
					if (id !== undefined && savedUser !== undefined && id !== savedUser) {
						finish();
						anchor = node;
						round = 0;
					}
					if (id !== undefined) savedUser = id;
				}
				if (batch) {
					const current = ensureGroup(node);
					current.rows.push(...batch.rows);
					current.insertAt = projected.length;
					continue;
				}
				if (isAssistant(node)) {
					const current = ensureGroup(node);
					current.activity.setThinkingHidden(node.hideThinkingBlock);
					appendThinking(current.rows, node.lastMessage, ++round);
					const container = node.contentContainer;
					const children = container.children;
					if (children.some(isThinkingRegion)) {
						restore.push(() => { container.children = children; });
						container.children = children.filter((child, index) => !isThinkingRegion(child)
							&& !(name(child) === "Spacer" && isThinkingRegion(children[index + 1])));
					}
					if (container.children.some((child) => name(child) === "Markdown")) current.prose = node;
				} else if (isTool(node)) {
					if (typeof node.isPartial !== "boolean" || typeof node.toolCallId !== "string") throw new Error("Unrecognized tool row");
					const current = ensureGroup(node);
					for (const row of toolRows(node, childrenByRoot.get(node), busy, files)) current.rows.push(row);
					// Replace the last native tool slot. Later prose streams below it unless another call appears.
					current.insertAt = projected.length;
					continue;
				}
				projected.push(node);
			}
			// During initial latency, use the same Activity node as the eventual tool/summary tree.
			if (busy && !group && anchor) ensureGroup(anchor);
			finish(true);
			transcript.children = projected;
			return originalRender.call(transcript, width);
		} catch {
			// Native display remains available on an incompatible host or a render failure.
			detach();
		} finally {
			for (const undo of restore) undo();
			transcript.children = attached ? original : original.filter((child) => !markers.has(child));
		}
		return originalRender.call(transcript, width);
	}

	function work(value: boolean) {
		if (!attached) return;
		busy = value;
		if (busy && !timer) {
			frame = 0;
			timer = setInterval(() => { frame = (frame + 1) % FRAME_COUNT; repaint(); }, 45);
			timer.unref();
		} else if (!busy && timer) {
			clearInterval(timer);
			timer = undefined;
			thinking = false;
			nestedById.clear();
		}
		repaint();
	}

	function detach() {
		if (!attached) return;
		work(false);
		attached = false;
		latest = undefined;
		if (transcript.render === render) {
			if (ownRender) Object.defineProperty(transcript, "render", ownRender);
			else Reflect.deleteProperty(transcript, "render");
		}
		unsubscribe?.();
		transcript.children = transcript.children.filter((child) => !markers.has(child));
		ctx.ui.setWorkingVisible(true);
	}

	transcript.render = render;
	try {
		unsubscribe = ctx.ui.onTerminalInput((data) => {
			if (!latest || !getKeybindings().matches(data, "app.tools.expand")) return;
			if (ui.hasOverlay() || !(ui.getFocusedComponent() instanceof CustomEditor)) return;
			if (!isKeyRelease(data) && !isKeyRepeat(data)) latest.toggle();
			return { consume: true };
		});
		ctx.ui.setWorkingVisible(false);
	} catch (error) { detach(); throw error; }
	return {
		detach, work,
		latest: () => latest,
		setThinking(value: boolean) { thinking = value; },
		// An image-only user or a custom trigger has no native user component.
		markPrompt() {
			if (!attached) return;
			const marker = { render: () => [], invalidate() {} };
			markers.add(marker);
			transcript.addChild(marker);
		},
		nestedStart(id: string, parent: string, toolName: string, args: unknown) {
			if (!attached) return;
			const root = nestedById.get(parent)?.root ?? transcript.children.findLast(
				(node): node is Tool => isTool(node) && node.toolName === "codemode" && node.toolCallId === parent,
			);
			if (!root) return;
			let children = childrenByRoot.get(root);
			if (!children) childrenByRoot.set(root, children = new Map());
			const child: Nested = { root, row: { id, name: toolName, args, nested: true, status: "running", body: () => child.output ?? "" } };
			children.set(id, child);
			nestedById.set(id, child);
			repaint();
		},
		nestedResult(id: string, result: ToolResult, isError?: boolean) {
			const child = nestedById.get(id);
			// A tool ignoring cancellation can report a late success after the script's final snapshot.
			if (!child || !child.root.isPartial) return;
			const { row } = child;
			if (isError !== undefined) row.status = isError ? "error" : "ok";
			if (isError === false) row.file = filePreview(row.name, row.args, result.content, result.details);
			if (row.file) row.args = { path: filePath(row.args) };
			child.output = row.file ? undefined : outputPreview(result.content);
			repaint();
		},
	};
}
