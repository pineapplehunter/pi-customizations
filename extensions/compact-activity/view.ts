import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown, mixColors, replaceControlCharacters, stripTerminalSequences, truncateToWidth,
	wrapTextWithAnsi, type Component, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { filePath, type FilePreview } from "./file-preview.ts";

export type Status = "running" | "ok" | "error" | "unfinished";
export type Output = readonly ({ type: "text"; text: string } | { type: "image" })[];
export type Row = {
	id: string;
	name: string;
	args?: unknown;
	status?: Status;
	nested?: boolean;
	scriptNotice?: boolean;
	file?: FilePreview;
	body?: () => string;
	summary?: () => string;
};

// A bounded display preview, not a copy of the tool result. Never draw tool-supplied terminal controls.
export function preview(text: string, keepIndent = false): string {
	const limit = 6000;
	let clean = stripTerminalSequences(text.slice(0, limit)).replace(/\r\n?/g, "\n");
	if (keepIndent) clean = clean.replace(/\t/g, "    ");
	clean = clean.split("\n").map(replaceControlCharacters).join("\n");
	return (keepIndent ? clean : clean.trim()) + (text.length > limit ? "\n…" : "");
}

export function outputPreview(content: Output | undefined): string {
	if (!content) return "";
	let text = "";
	for (const block of content) {
		if (text.length > 6000) break;
		text += (text ? "\n" : "") + (block.type === "text" ? block.text : "[Image output]");
	}
	return preview(text);
}

function describe(args: unknown): string {
	if (!args) return "";
	if (typeof args === "string") return args;
	if (typeof args !== "object" || Array.isArray(args)) return JSON.stringify(args) ?? "";
	const values = args as Record<string, unknown>;
	for (const key of ["path", "filePath", "command", "query", "url", "pattern"]) {
		if (typeof values[key] === "string") return values[key];
	}
	return Object.keys(values).length ? JSON.stringify(values) : "";
}

export const FRAME_COUNT = 14;

export class Activity implements Component {
	rows: Row[] = [];
	expanded = false;
	busy = false;
	thinking = false;
	frame = 0;
	private details = new Set<string>();
	private thinkingHidden = false;
	private targets: Array<() => void | undefined> = [];
	private layoutAnchor?: Component;
	private reservedRows = 0;
	private markdown = new Map<string, Markdown>();
	private markdownColors?: Theme["colors"];

	constructor(private theme: Theme, private repaint: () => void, private terminalRows: () => number) {}
	invalidate() { this.markdown.clear(); }

	// Close existing details on a native hide transition, not on every render while hidden.
	setThinkingHidden(hidden: boolean) {
		if (hidden && !this.thinkingHidden) {
			for (const row of this.rows) if (row.summary) this.details.delete(row.id);
			this.markdown.clear();
		}
		this.thinkingHidden = hidden;
	}

	setLayoutAnchor(anchor: Component | undefined) {
		if (anchor !== this.layoutAnchor) this.reservedRows = 0;
		this.layoutAnchor = anchor;
	}

	toggle() { this.expanded = !this.expanded; this.repaint(); }

	toggleDetail(index: number): boolean {
		const row = this.rows[index - 1];
		if (!row) return false;
		this.expanded = true;
		this.toggleRow(row);
		return true;
	}

	private toggleRow(row: Row) {
		if (this.details.delete(row.id)) this.markdown.delete(row.id);
		else this.details.add(row.id);
		this.repaint();
	}

	private renderSummary(id: string, source: string, width: number) {
		const theme = this.theme;
		if (this.markdownColors !== theme.colors) {
			this.invalidate();
			this.markdownColors = theme.colors;
		}
		let markdown = this.markdown.get(id);
		if (!markdown) {
			markdown = new Markdown("", 0, 0, getMarkdownTheme(), {
				color: (text) => theme.fg("thinkingText", text),
				italic: true,
			});
			this.markdown.set(id, markdown);
		}
		markdown.setText(preview(source, true));
		return markdown.render(width);
	}

	handleMouse(event: TuiMouseEvent) {
		const toggle = this.targets[event.y];
		if (event.type !== "click" || event.button !== "left" || !toggle) return;
		toggle();
		return { handled: true };
	}

	render(width: number): string[] {
		this.targets = [];
		const theme = this.theme;
		const done = this.rows.filter((row) => !row.scriptNotice && (row.status === "ok" || row.status === "error")).length;
		const failures = this.rows.filter((row) => !row.scriptNotice && row.status === "error").length;
		const scriptFailed = this.rows.some((row) => row.name === "codemode" && !row.nested && row.status === "error");
		const summaries = this.rows.filter((row) => !row.status).length;
		const plural = (n: number, singular: string, plural: string) => `${n} ${n === 1 ? singular : plural}`;
		const counts = [
			failures && theme.fg("error", plural(failures, "failure", "failures")),
			scriptFailed && theme.fg("error", "codemode failed"),
			done && plural(done, "call done", "calls done"),
			summaries && plural(summaries, "thinking summary", "thinking summaries"),
		].filter(Boolean).join(" · ");
		let dot = " ";
		if (this.busy) {
			// pi-compact-tools' 14-frame cadence, between the active theme's dim and text tones.
			const wave = (1 + Math.cos(this.frame * 2 * Math.PI / FRAME_COUNT)) / 2;
			dot = theme.style("⦁", { fg: mixColors(theme.colors.dim, theme.colors.text, 0.1 + 0.6 * wave) });
		}
		const lines = ["", ` ${theme.fg("dim", this.expanded ? "▾" : "▸")} ${dot} ${theme.bold(theme.fg("text", "Activity"))}${counts ? ` · ${counts}` : ""}`];
		this.targets[1] = () => this.toggle();
		const visible = this.rows.filter((row) => this.expanded || row.status === "running");
		if (this.thinking && !visible.some((row) => row.status === "running") && (!this.expanded || !summaries)) {
			visible.push({ id: "thinking", name: "Thinking…" });
		}
		if (this.layoutAnchor && !this.expanded) {
			// Keep only a high-water mark of the visible event rows, not old labels or detail height.
			const limit = Math.floor(this.terminalRows() / 3);
			this.reservedRows = Math.min(limit, Math.max(this.reservedRows, visible.length));
		}
		for (const [at, row] of visible.entries()) {
			const last = at === visible.length - 1;
			const mark = row.status === "ok" ? theme.fg("success", "✓ ")
				: row.status === "error" ? theme.fg("error", "✗ ") : "";
			const unfinished = row.status === "unfinished" ? theme.fg("dim", " (unfinished)") : "";
			const snippet = row.name === "codemode" && !row.nested ? ""
				: (["read", "write", "edit"].includes(row.name) ? filePath(row.args) : undefined) ?? describe(row.args);
			const title = `${row.nested ? "(codemode) " : ""}${row.name}`;
			const rail = theme.fg("dim", last ? " └─ " : " ├─ ");
			const number = this.expanded && row.id !== "thinking" ? theme.fg("dim", `${at + 1}. `) : "";
			const label = theme.fg(row.status ? "toolTitle" : "thinkingText", replaceControlCharacters(stripTerminalSequences(title)));
			if (row.id !== "thinking") this.targets[lines.length] = () => this.toggleRow(row);
			const changes = row.file?.changes;
			const stats = changes ? `  ${theme.fg("toolDiffAdded", `+${changes.added}`)} ${theme.fg("toolDiffRemoved", `−${changes.removed}`)}` : "";
			lines.push(rail + number + mark + label + unfinished + (snippet ? ` ${theme.fg("muted", preview(snippet).replace(/\s+/g, " "))}` : "") + stats);
			if (this.details.has(row.id)) {
				const prefix = theme.fg("dim", last ? "    " : " │  ");
				if (row.summary) {
					const detail = this.renderSummary(row.id, row.summary(), Math.max(1, width - 4));
					for (const line of detail.slice(0, 40)) lines.push(prefix + line);
					if (detail.length > 40) lines.push(prefix + theme.fg("dim", "…"));
					continue;
				}
				if (row.file) {
					for (const line of row.file.render(Math.max(1, width - 4), theme)) lines.push(prefix + line);
					continue;
				}
				const args = row.args === undefined ? "" : preview(typeof row.args === "string" ? row.args : JSON.stringify(row.args, null, 2));
				const body = row.body?.();
				const text = [body || (row.status === "running" ? "" : "No output available"), args && `Arguments: ${args}`].filter(Boolean).join("\n");
				const detail = wrapTextWithAnsi(text, Math.max(1, width - 4));
				for (const line of detail.slice(0, 40)) lines.push(prefix + theme.fg("toolOutput", line));
				if (detail.length > 40) lines.push(prefix + theme.fg("dim", "…"));
			}
		}
		if (!this.expanded) {
			while (lines.length < 2 + this.reservedRows) lines.push("");
		}
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}
}
