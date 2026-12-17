import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const STATUS_ARGS = [
	"--no-optional-locks", "--no-lazy-fetch", "status",
	"--porcelain=v2", "--branch", "--ahead-behind", "--untracked-files=normal", "--renames",
];

function formatStatus(stdout: string): string {
	const counts = { "=": 0, "+": 0, "!": 0, "»": 0, "✘": 0, "?": 0, "⇡": 0, "⇣": 0 };
	for (const line of stdout.split("\n")) {
		if (line.startsWith("1 ") || line.startsWith("2 ")) {
			// Porcelain v2 quotes paths with newlines, so only the record prefix matters.
			const index = line[2];
			const worktree = line[3];
			if (index !== ".") counts["+"]++;
			if (worktree !== "." && worktree !== "R" && worktree !== "D") counts["!"]++;
			if (index === "R" || worktree === "R") counts["»"]++;
			if (index === "D" || worktree === "D") counts["✘"]++;
		} else if (line.startsWith("u ")) {
			counts["="]++;
		} else if (line.startsWith("? ")) {
			counts["?"]++;
		} else if (line.startsWith("# branch.ab ")) {
			const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
			if (match) {
				counts["⇡"] = Number(match[1]);
				counts["⇣"] = Number(match[2]);
			}
		}
	}
	return Object.entries(counts).flatMap(([symbol, count]) => count ? [`${symbol}${count}`] : []).join(" ");
}

export default function (pi: ExtensionAPI) {
	let refresh: (() => Promise<void>) | undefined;
	let stop: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const controller = new AbortController();
		const { signal } = controller;
		let running = false;
		let retryAt = 0;
		let displayed = "";

		async function check() {
			if (signal.aborted || running || performance.now() < retryAt) return;
			running = true;
			let status = "";
			try {
				const result = await pi.exec("git", STATUS_ARGS, {
					cwd: ctx.cwd, signal, timeout: 1_000, maxBuffer: 1024 * 1024,
				});
				if (result.killed || result.truncated) retryAt = performance.now() + 60_000;
				else if (result.code === 0) status = formatStatus(result.stdout);
			} catch {
				// Git is unavailable; clear the status.
			} finally {
				running = false;
			}
			if (!signal.aborted && status !== displayed) {
				displayed = status;
				ctx.ui.setStatus("git-status", status ? `git: ${status}` : undefined);
			}
		}

		refresh = check;
		const timer = setInterval(() => void check(), 10_000);
		timer.unref();
		stop = () => {
			clearInterval(timer);
			controller.abort();
			ctx.ui.setStatus("git-status", undefined);
		};
		void check();
	});

	pi.on("turn_end", () => { void refresh?.(); });
	pi.on("session_shutdown", () => {
		stop?.();
		stop = refresh = undefined;
	});
}
