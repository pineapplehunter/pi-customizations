import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("wrapper", {
    description: "Show the host path backing /tmp",
    handler: async (_args, ctx) => {
      const path = process.env.PI_WRAPPER_TMP;
      if (path) ctx.ui.notify(path, "info");
      else ctx.ui.notify("No wrapper tmp path available.", "warning");
    },
  });
}
