import { getLanguageFromPath, highlightCode, renderDiff, type Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Output } from "./view.ts";

const MAX_CHARS = 6000;
const MAX_ROWS = 40;
// Native read appends these notices to its text, including when the caller set limit.
const READ_FOOTER = /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\n]*\.|\d+ more lines in file\.) Use offset=\d+ to continue\.\])$/u;
type FileDetails = { diff?: unknown; truncation?: { firstLineExceedsLimit?: boolean } };

export type FilePreview = {
	changes?: { added: number; removed: number };
	render(width: number, theme: Theme): string[];
};

export function filePath(args: unknown): string | undefined {
	const values = args as Record<string, unknown> | undefined;
	for (const path of [values?.path, values?.file_path, values?.filePath]) {
		if (typeof path === "string") return path;
	}
}

function cleanCode(text: string): string {
	return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "   ")
		.split("\n").map(replaceControlCharacters).join("\n");
}

function boundedBody(text: string, endsAtEOF: boolean) {
	const clipped = text.length > MAX_CHARS;
	// Copy a long substring so an in-memory child preview cannot keep its full result alive.
	let body = cleanCode(clipped ? [...text.slice(0, MAX_CHARS)].join("") : text);
	if (!clipped && endsAtEOF) body = body.replace(/\n$/, ""); // A final newline terminates the last line.
	const lines = body.split("\n", MAX_ROWS + 1);
	return { lines: lines.slice(0, MAX_ROWS), clipped: clipped || lines.length > MAX_ROWS };
}

function makePreview(body: ReturnType<typeof boundedBody>, paint: (source: string[], theme: Theme) => string[], footer?: string): FilePreview {
	let cache: { width: number; colors: Theme["colors"]; rows: string[] } | undefined;
	return {
		render(width, theme) {
			// Pi's theme is a stable proxy; its colors change when the actual theme changes.
			const colors = theme.colors;
			if (cache?.width === width && cache.colors === colors) return cache.rows;
			const notice = footer ? wrapTextWithAnsi(footer, width).slice(0, MAX_ROWS - 1) : [];
			const limit = MAX_ROWS - notice.length;
			const clipped = body.clipped || body.lines.length > limit;
			const rows = paint(body.lines, theme).slice(0, limit - Number(clipped));
			if (clipped) rows.push(theme.fg("dim", "…"));
			rows.push(...notice.map((line) => theme.fg("dim", line)));
			cache = { width, colors, rows: rows.map((line) => truncateToWidth(line, width, "…")) };
			return cache.rows;
		},
	};
}

function editPreview(diff: string): FilePreview {
	let added = 0;
	let removed = 0;
	for (const change of diff.matchAll(/^([+-]) *\d+ /gm)) {
		if (change[1] === "+") added++;
		else removed++;
	}
	const preview = makePreview(boundedBody(diff, true), (lines, theme) =>
		renderDiff(lines.join("\n")).split("\n").map((rendered, i) => {
			const source = lines[i];
			if (stripTerminalSequences(rendered) === source) return rendered;
			// Pi's word-level diff may normalize whitespace. Keep the recorded line in that case.
			return theme.fg(source.startsWith("+") ? "toolDiffAdded" : source.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext", source);
		}));
	if (added || removed) preview.changes = { added, removed };
	return preview;
}

function codePreview(text: string | undefined, args: unknown, start: number, footer?: string): FilePreview {
	const body = text === undefined ? { lines: [], clipped: false } : boundedBody(text, !footer);
	const language = getLanguageFromPath(filePath(args) ?? "");
	return makePreview(body, (lines, theme) => {
		if (!lines.length) return [];
		const digits = String(start + lines.length - 1).length;
		return highlightCode(lines.join("\n"), language).map((line, i) =>
			theme.fg("dim", String(start + i).padStart(digits)) + "  " + line);
	}, footer && cleanCode(footer.slice(0, MAX_CHARS)));
}

// Only called for settled, successful results. The preview retains a bounded source, not the result.
export function filePreview(name: string, args: unknown, content: Output | undefined, rawDetails: unknown): FilePreview | undefined {
	const details = rawDetails as FileDetails | undefined;
	if (name === "edit" && typeof details?.diff === "string" && details.diff) return editPreview(details.diff);
	const values = args as Record<string, unknown> | undefined;
	if (name === "write" && typeof values?.content === "string") {
		return values.content ? codePreview(values.content, args, 1) : codePreview(undefined, args, 1, "Empty file");
	}
	if (name !== "read" || content?.length !== 1 || content[0]?.type !== "text" || !content[0].text) return;
	const text = content[0].text;
	if (details?.truncation?.firstLineExceedsLimit) return codePreview(undefined, args, 1, text);
	if (text.startsWith("Read image file [")) return;
	const { offset } = values ?? {};
	const start = typeof offset === "number" && Number.isFinite(offset) ? Math.max(1, Math.trunc(offset)) : 1;
	const footer = READ_FOOTER.exec(text);
	const body = footer ? text.slice(0, footer.index) : text;
	return codePreview(!body && values?.limit === 0 ? undefined : body, args, start, footer?.[1]);
}
