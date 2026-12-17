import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("networking", {
    description: "Show forwarded ports and host URLs for this Pi instance",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      if (args.trim()) {
        ctx.ui.notify("Usage: /networking", "info");
        return;
      }

      try {
        const { stdout, stderr, code } = await pi.exec("pi-networking-mcp", ["status"], { timeout: 5_000 });
        if (code !== 0) throw new Error(stderr.trim() || "Networking helper did not respond.");
        const { ports } = JSON.parse(stdout) as { ports: { url: string }[] };
        ctx.ui.notify(
          ports.length ? `Forwarded ports:\n${ports.map(({ url }) => url).join("\n")}` : "No forwarded ports for this Pi instance.",
          "info",
        );
      } catch (error) {
        ctx.ui.notify(`Could not read networking status: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
