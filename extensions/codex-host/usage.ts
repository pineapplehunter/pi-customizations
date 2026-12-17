import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Window = { label: string; remaining: number; minutes?: number; resetsAt?: number };
type Usage = { windows: Window[]; plan?: string; resetCount?: number; credits?: number | string };
type ResetOption = { key: string; title: string; description?: string; expiresAt?: number };
type BrokerCall = <T>(path: string, data: object, signal?: AbortSignal) => Promise<T>;
const isCodex = (ctx?: ExtensionContext) => ctx?.model?.provider === "codex-host";

function duration(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const rest = minutes % 60;
  return [days && `${days}d`, hours && `${hours}h`, rest && `${rest}m`].filter(Boolean).join(" ") || "0m";
}

function compactDuration(minutes: number): string {
  if (minutes > 1440) return `${Math.floor(minutes / 1440)}d`;
  if (minutes > 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.ceil(minutes)}m`;
}

function windowText(window: Window, compact = false): string {
  const reset = ((window.resetsAt ?? 0) - Date.now()) / 60_000;
  const countdown = reset > 0 ? ` ↻ ${compact ? compactDuration(reset) : duration(Math.ceil(reset))}` : "";
  const period = window.minutes === 10_080 ? (compact ? "wk" : "weekly") :
    window.minutes === undefined ? "limit" : duration(window.minutes);
  return `${period} ${window.remaining.toFixed(0)}%${compact ? "" : " left"}${countdown}`;
}

function statusWindows(windows: Window[], model: ExtensionContext["model"]): Window[] {
  const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const labels = [...new Set(windows.map(({ label }) => label))];
  const keys = model ? [model.id, model.name].map(normalize).filter(Boolean) : [];
  const variants = keys.flatMap((key) => key.match(/(?:^|-)codex-(.+)$/)?.slice(1) ?? []);
  const extras = labels.filter((label) => label !== "Codex");
  const exact = extras.filter((label) => keys.includes(normalize(label)));
  const related = extras.filter((label) => variants.some((variant) => `-${normalize(label)}-`.includes(`-${variant}-`)));
  const preferred = exact.length === 1 ? exact[0] : related.length === 1 ? related[0] :
    labels.includes("Codex") ? "Codex" : labels.length === 1 ? labels[0] : undefined;
  return windows.filter(({ label }) => label === preferred);
}

export function installUsage(pi: ExtensionAPI, call: BrokerCall, fastEnabled: () => boolean) {
  let ctx: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: AbortController | undefined;
  let sample: { usage: Usage; at: number } | undefined;
  function paint() {
    if (!ctx || ctx.mode !== "tui") return;
    if (!isCodex(ctx)) return ctx.ui.setStatus("codex-host-usage", undefined);
    const fast = fastEnabled() ? " \uf0e7" : ""; // Nerd Fonts: Font Awesome bolt.
    const usage = sample?.usage;
    const windows = statusWindows(usage?.windows ?? [], ctx.model);
    const limits = windows.map((w) => windowText(w, true)).join(" · ");
    const detail = limits ? `${windows[0].label === "Codex" ? "" : `${windows[0].label} · `}${limits}` :
      usage?.credits !== undefined ? `Credits: ${usage.credits}` : "";
    ctx.ui.setStatus("codex-host-usage", fast || detail
      ? `Codex${fast}${detail ? ` · ${detail}` : ""}` : undefined);
  }
  function update() {
    paint();
    if (ctx?.mode !== "tui" || !isCodex(ctx)) {
      pending?.abort();
      pending = undefined;
      return;
    }
    if (pending || (sample && Date.now() - sample.at < 5 * 60_000)) return;
    const current = new AbortController();
    pending = current;
    void call<Usage>("/v1/usage", {}, current.signal).then((usage) => {
      if (pending === current) sample = { usage, at: Date.now() };
    }).catch(() => {}).finally(() => {
      if (pending === current) {
        pending = undefined;
        paint();
      }
    });
  }
  pi.on("session_start", (_, context) => {
    ctx = context;
    update();
    timer = setInterval(update, 60_000);
    timer.unref?.();
  });
  pi.on("model_select", (_, context) => { ctx = context; update(); });
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    pending?.abort();
    pending = undefined;
    sample = undefined;
    ctx?.ui.setStatus("codex-host-usage", undefined);
    ctx = undefined;
  });

  pi.registerCommand("usage", {
    description: "Show host Codex usage and reset credits",
    handler: async (_, context) => {
      if (!isCodex(context)) return context.ui.notify("Select a host Codex model to see usage.", "info");
      try {
        while (true) {
          const usage = await call<Usage>("/v1/usage", {});
          if (isCodex(ctx)) {
            pending?.abort();
            pending = undefined;
            sample = { usage, at: Date.now() };
            paint();
          }
          const lines = [`Codex${usage.plan ? ` (${usage.plan})` : ""} · ChatGPT subscription limits`,
            ...usage.windows.map((w) => `${w.label}: ${windowText(w)}`),
            ...(usage.credits === undefined ? [] : [`Credits: ${usage.credits}`]),
            `Reset credits: ${usage.resetCount ?? "check availability"}`];
          if (!context.hasUI) return context.ui.notify(lines.join("\n"), "info");
          const choice = await context.ui.select(lines.join("\n"), ["Refresh", "Check reset credits", "Close"]);
          if (choice === "Refresh") continue;
          if (choice !== "Check reset credits") return;
          const { count, options } = await call<{ count: number; options: ResetOption[] }>("/v1/reset-options", {});
          if (!options.length) {
            context.ui.notify(count ? "No selectable reset credits." : "No reset credits available.", "info");
            continue;
          }
          const labels = options.map((option, index) => `${index + 1}. ${option.title}${option.expiresAt ? ` (expires ${new Date(option.expiresAt).toLocaleString()})` : ""}`);
          const selected = await context.ui.select(`Reset credits (${count})`, labels);
          const option = options[labels.indexOf(selected ?? "")];
          if (!option) continue;
          const confirmed = await context.ui.confirm("Redeem one Codex reset credit?",
            [selected, option.description, "This consumes one earned reset credit."].filter(Boolean).join("\n"));
          if (!confirmed) continue;
          const { code } = await call<{ code: string }>("/v1/reset", { key: option.key });
          const outcomes: Record<string, string> = { reset: "Usage reset.", already_redeemed: "Credit was already redeemed.",
            nothing_to_reset: "There is nothing to reset.", no_credit: "No reset credit was available." };
          context.ui.notify(outcomes[code] ?? "Unknown reset outcome.", "info");
        }
      } catch (error) {
        context.ui.notify(error instanceof Error ? error.message : "Codex usage unavailable.", "warning");
      }
    },
  });
  return update;
}
