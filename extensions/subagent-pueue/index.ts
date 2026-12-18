import { lstatSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inlineCode, type CompletionFormat, type LogFormat, type QueueState, type Task } from "../pueue-tool/hooks.ts";
import { ActivityParser } from "./activity.ts";

function subagent(task: Task): { name: string; response: string } | undefined {
  const label = task.group === "subagent" && task.label?.match(/^subagent:[^:]+:(.+)$/)?.[1];
  if (!label) return;
  let value: unknown;
  try {
    value = JSON.parse(label);
  } catch {
    return;
  }
  if (!Array.isArray(value) || value.length !== 2 || !value.every((part) => typeof part === "string")) return;
  return { name: value[0], response: value[1] };
}

function hasResponse(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

// This is intentionally outside the standalone pi-pueue package. The public
// extension knows only optional presentation hooks and a generic readiness event.
export default function (pi: ExtensionAPI) {
  let context: ExtensionContext | undefined;
  let state: QueueState = { ready: false };
  let finished = false;
  const child = process.env.PI_SUBAGENT_ROLE === "child";

  function finish(): void {
    if (!child || !context || finished || !context.isIdle() || (!state.ready && !state.error)) return;
    finished = true;
    pi.appendEntry("pueue-subagent-exit", { success: !state.error, error: state.error });
    context.shutdown();
  }

  const unsubscribe = [
    pi.events.on("pueue:format-completion", (data) => {
      const event = data as CompletionFormat;
      const task = event.task;
      const worker = subagent(task);
      if (!worker) return;
      let summary = event.content.split("  \n", 1)[0].replace(JSON.stringify(task.label), () => JSON.stringify(worker.name));
      const result = typeof task.status === "object" ? task.status.Done?.result : undefined;
      if (result && typeof result === "object" && "Failed" in result) {
        summary = summary.replace(`: ${JSON.stringify(result)}`, `: ${JSON.stringify({ Failure: result.Failed })}`);
      }
      const detail = result !== "Success" ? "Inspect logs for detail."
        : hasResponse(worker.response) ? `Read ${inlineCode(worker.response)}.`
        : "Response was not found. inspect log or resume with `--resume`.";
      event.name = worker.name;
      event.summary = summary;
      event.content = `${summary}  \n${detail}`;
      event.omitProcessHint = true;
    }),
    pi.events.on("pueue:format-log", (data) => {
      const event = data as LogFormat;
      const worker = subagent(event.task);
      if (!worker) return;
      event.name = worker.name.replace(/\s+/g, " ");
      event.mode = "Activity";
      const parser = new ActivityParser();
      event.parseLine = (line) => parser.parse(line);
    }),
    pi.events.on("pueue:state", (data) => {
      state = data as QueueState;
      finish();
    }),
  ];

  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    finish();
  });

  pi.registerCommand("subagent-pueue-status", {
    description: "Show the private subagent/Pueue lifecycle integration status",
    handler: async (_args, ctx) => {
      ctx.ui.notify(state.error ?? (state.ready ? "Background results processed." : "Subagent Pueue adapter loaded."), state.error ? "error" : "info");
    },
  });

  pi.on("session_shutdown", () => {
    context = undefined;
    for (const off of unsubscribe) off();
  });
}
