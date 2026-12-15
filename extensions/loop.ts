import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { privateQueueBlocksRepeat } from "./pueue-tool/daemon.ts";

const NOTIFY_TOOL = "mcp__notifications__notify";
const USAGE = "/loop | /loop [--ignore-group <group>]… <prompt> | /loop off";

export default function (pi: ExtensionAPI) {
  let armed: { prompt: string; ignoredGroups: ReadonlySet<string> } | undefined;

  function stop(ctx: ExtensionContext) {
    const wasArmed = armed !== undefined;
    armed = undefined;
    ctx.ui.setStatus("loop", undefined);
    return wasArmed ? "Loop stopped." : "No loop is armed.";
  }

  pi.registerCommand("loop", {
    description: `Show, arm, or stop the repeat prompt: ${USAGE}`,
    handler: async (args, ctx) => {
      const usage = `Usage: ${USAGE}`;
      let prompt = args.trim();
      if (!prompt) {
        ctx.ui.notify(armed ? `${usage}\n\nCurrent loop prompt:\n${armed.prompt}` : usage, "info");
        return;
      }
      if (prompt === "off") {
        ctx.ui.notify(stop(ctx), "info");
        return;
      }

      const ignoredGroups = new Set<string>();
      while (/^--ignore-group(?:\s|$)/.test(prompt)) {
        const option = /^--ignore-group\s+(\S+)(?:\s+|$)/.exec(prompt);
        if (!option || option[1].startsWith("--")) {
          ctx.ui.notify(usage, "info");
          return;
        }
        ignoredGroups.add(option[1]);
        prompt = prompt.slice(option[0].length);
      }
      if (!prompt) {
        ctx.ui.notify(usage, "info");
        return;
      }
      armed = { prompt, ignoredGroups };
      ctx.ui.setStatus("loop", "loop: armed");
    },
  });

  pi.registerTool({
    name: "stop_loop",
    label: "Stop loop",
    description: "Stop the user's armed repeat prompt when the main task is finished and notify the user (with a progress summary on Discord when configured). Does not cancel running jobs or end the current turn.",
    parameters: Type.Object({
      progress: Type.String({
        minLength: 1,
        maxLength: 4096,
        description: "A concise Markdown summary of what was accomplished since the task began, covering all loop iterations rather than just the latest one. This is sent to Discord.",
      }),
    }),
    reachesTools: () => [NOTIFY_TOOL],
    async execute(_id, { progress }, _signal, _update, ctx) {
      const wasArmed = armed !== undefined;
      let text = stop(ctx);
      if (wasArmed) {
        if (ctx.hasUI) ctx.ui.notify(text, "info");
        if (ctx.tools.some((tool) => tool.name === NOTIFY_TOOL)) {
          const result = await ctx.executeTool(NOTIFY_TOOL, {
            title: "Loop stopped",
            content: progress,
          });
          text += result.isError ? " Discord notification failed." : " Discord notification sent.";
        }
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.on("agent_settled", async (event, ctx) => {
    const current = armed;
    if (!current) return;
    if (event.aborted) { stop(ctx); return; }
    if (ctx.hasPendingMessages()) return;
    let blocked: boolean;
    try {
      blocked = await privateQueueBlocksRepeat(current.ignoredGroups);
    } catch (error) {
      if (current === armed) {
        stop(ctx);
        ctx.ui.notify(`Loop stopped: cannot check the private Pueue queue. ${String(error)}`, "warning");
      }
      return;
    }
    if (current !== armed) return;
    if (blocked) {
      ctx.ui.setStatus("loop", "loop: waiting for Pueue");
    } else {
      ctx.ui.setStatus("loop", "loop: armed");
      if (!ctx.hasPendingMessages()) {
        pi.sendMessage({ customType: "loop-prompt", content: current.prompt, display: true }, { triggerTurn: true });
      }
    }
  });

  pi.on("session_tree", (_event, ctx) => { stop(ctx); });
  pi.on("session_shutdown", (_event, ctx) => { stop(ctx); });
}
