import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GIT_ICON = "\ue0a0"; // Powerline branch.
const STATUS_ARGS = [
	"--no-optional-locks", "--no-lazy-fetch", "status",
	"--porcelain=v2", "--branch", "--ahead-behind", "--untracked-files=normal", "--renames",
];

function formatStatus(stdout: string): string {
	const flags = { "=": false, "+": false, "!": false, "»": false, "✘": false, "?": false, "⇡": false, "⇣": false };
	for (const line of stdout.split("\n")) {
		if (line.startsWith("1 ") || line.startsWith("2 ")) {
			// Porcelain v2 quotes paths with newlines, so only the record prefix matters.
			const index = line[2];
			const worktree = line[3];
			if (index !== ".") flags["+"] = true;
			if (worktree !== "." && worktree !== "R" && worktree !== "D") flags["!"] = true;
			if (index === "R" || worktree === "R") flags["»"] = true;
			if (index === "D" || worktree === "D") flags["✘"] = true;
		} else if (line.startsWith("u ")) {
			flags["="] = true;
		} else if (line.startsWith("? ")) {
			flags["?"] = true;
		} else if (line.startsWith("# branch.ab ")) {
			const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
			if (match) {
				flags["⇡"] = Number(match[1]) > 0;
				flags["⇣"] = Number(match[2]) > 0;
			}
		}
	}
	return Object.entries(flags).filter(([, present]) => present).map(([symbol]) => symbol).join("");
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
				ctx.ui.setStatus("git-status", status ? `${GIT_ICON} ${status}` : undefined);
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
