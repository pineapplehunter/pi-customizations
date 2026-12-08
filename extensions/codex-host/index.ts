import { createHmac, randomBytes } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import {
  lazyStream,
  type Api,
  type AssistantMessageEvent,
  type Model,
  type ModelsApiStreamOptions,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FAST_ENV, fastIsActive, parseFastSetting, readFastDefault, saveFastDefault } from "./fast.js";
import { installUsage, type Account } from "./usage.js";
import { chooseRoute, ID, isRoute, readRouteDefault, ROUTES, saveRouteDefault, sessionRoute, type Route } from "./route.js";

type Catalog = { routes: Route[]; models: Model<Api>[]; warning?: string };
const automaticRoute = (routes?: Route[]) => routes?.includes("auto") ? "auto" : routes?.[0];
const BASE = "http://codex-host.invalid"; // Never used as a network destination.
const AUTH = { apiKey: "local-codex-broker" }; // Non-secret availability marker.
const FAST_USAGE = "Usage: /fast or /fast default <on|off|YYYY-MM-DD> (expires at midnight UTC)";

function connect(socketPath: string, path: string, signal?: AbortSignal, data?: unknown): Promise<IncomingMessage> {
  const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, signal, agent: false, method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json", "Content-Length": body.length,
        ...(path === "/v1/chat" ? { "X-Pi-Codex-Route-Events": "1", "X-Pi-Codex-Status-Events": "1" } : {}) } : undefined,
    }, resolve);
    req.on("error", reject);
    req.end(body);
  });
}

async function readJson<T>(res: IncomingMessage): Promise<T> {
  const buffers = [];
  for await (const chunk of res) buffers.push(chunk);
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const socket = process.env.PI_CODEX_HOST_SOCKET;
  if (!socket) return;
  // Two Pi clients using the same logical session ID must not share a live socket.
  const sessionNamespace = randomBytes(32);

  let catalog: Catalog | undefined;
  let checkedAt = 0;
  const discover = async (signal?: AbortSignal, force = false, allowNetwork = false) => {
    if (!force && !allowNetwork && catalog && Date.now() - checkedAt < 5_000) return catalog;
    const timeout = AbortSignal.timeout(allowNetwork ? 12_000 : 2_000);
    const path = allowNetwork ? `/v1/catalog?${force ? "force" : "refresh"}=1` : "/v1/catalog";
    const res = await connect(socket, path, signal ? AbortSignal.any([signal, timeout]) : timeout);
    if (res.statusCode !== 200) {
      res.destroy();
      throw new Error("Codex broker catalog unavailable.");
    }
    catalog = await readJson<Catalog>(res);
    checkedAt = Date.now();
    return catalog;
  };
  const initial = await discover(undefined, false, process.env.PI_OFFLINE === undefined).catch(() => undefined);
  let defaultRoute = await readRouteDefault().catch(() => undefined);
  let route = defaultRoute ?? automaticRoute(initial?.routes);
  let autoAccount: Account | undefined;
  let sessionVersion = 0;
  const isSubagent = process.env.PI_SUBAGENT_ROLE === "child";
  // A child with no launch snapshot must not pick up a default the parent opted out of.
  let fastDefault = isSubagent
    ? parseFastSetting(process.env[FAST_ENV])
    : await readFastDefault().catch(() => undefined);
  let fastVerified = false;
  let fastOverride: "on" | "off" | undefined;
  let fastCheck: AbortController | undefined;
  const fastSetting = () => fastOverride ?? fastDefault;
  const fastEnabled = () => fastVerified && fastIsActive(fastSetting());
  const stopFast = () => {
    fastVerified = false;
    fastCheck?.abort();
    fastCheck = undefined;
  };
  const publishFastSetting = () => {
    const setting = fastSetting();
    // Shell launches snapshot this preference; the child checks its own model and route.
    if (!isSubagent && setting && fastIsActive(setting)) process.env[FAST_ENV] = setting;
    else delete process.env[FAST_ENV];
  };
  const applyFastDefault = async (ctx: ExtensionContext) => {
    stopFast();
    if (fastOverride === "on") fastOverride = undefined;
    publishFastSetting();
    if (fastIsActive(fastSetting()) && ctx.model?.provider === ID) await enableFast(ctx);
  };
  pi.on("model_select", async ({ model, previousModel }, ctx) => {
    if (model.id !== previousModel?.id || model.provider !== previousModel?.provider) await applyFastDefault(ctx);
  });

  const clearAutoAccount = () => { autoAccount = undefined; sessionVersion++; };
  pi.on("session_start", async (_, ctx) => {
    route = sessionRoute(ctx) ?? defaultRoute ?? automaticRoute(catalog?.routes);
    clearAutoAccount();
    fastOverride = undefined;
    await applyFastDefault(ctx);
  });
  pi.on("session_shutdown", () => { clearAutoAccount(); stopFast(); delete process.env[FAST_ENV]; });
  const call = async <T>(path: string, data: object, signal?: AbortSignal, timeoutMs = 12_000) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const res = await connect(socket, path, signal ? AbortSignal.any([timeout, signal]) : timeout, data);
    const result = await readJson<T & { error?: string }>(res);
    if (res.statusCode !== 200) throw new Error(result.error ?? "Codex broker request failed.");
    return result;
  };
  const currentRoute = () => route ?? automaticRoute(catalog?.routes);
  const updateUsage = installUsage(pi, call, currentRoute, () => autoAccount, fastEnabled);
  async function enableFast(ctx: ExtensionContext, manual = false) {
    if (ctx.model?.provider !== ID) return ctx.ui.notify("Select a host Codex model to use /fast.", "info");
    if (fastCheck) return ctx.ui.notify("Checking Codex Fast capability.", "info");
    const selected = currentRoute();
    if (!selected) return ctx.ui.notify("No host Codex route is available.", "warning");
    const check = new AbortController();
    fastCheck = check;
    try {
      const result = await call<{ account: Account; capability: "supported" | "unsupported" | "unknown" }>(
        "/v1/fast", { model: ctx.model.id, route: selected }, check.signal, 18_000);
      if (fastCheck !== check || currentRoute() !== selected) return;
      if (result.capability !== "supported") {
        const account = ROUTES[result.account];
        return ctx.ui.notify(result.capability === "unsupported"
          ? `Codex ${account} does not advertise Fast for this model.`
          : `Could not verify Fast on Codex ${account}. Fast remains off.`, "warning");
      }
      if (manual) {
        fastOverride = "on";
        publishFastSetting();
      } else if (!fastIsActive(fastSetting())) return;
      fastVerified = true;
      updateUsage();
      ctx.ui.notify(`Codex Fast on (verified on ${ROUTES[result.account]}). Priority can use more quota.`, "info");
    } catch (error) {
      if (!check.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : "Could not verify Codex Fast.", "warning");
    } finally {
      if (fastCheck === check) fastCheck = undefined;
    }
  }
  pi.registerCommand("fast", {
    description: "Toggle Codex Fast or set a global default (optionally with an expiry date)",
    handler: async (args, ctx) => {
      const [action, value, extra] = args.trim().split(/\s+/);
      if (action === "default" && !extra) {
        if (isSubagent) return ctx.ui.notify("Set the Fast default in the parent Pi session.", "warning");
        const setting = parseFastSetting(value);
        if (value !== "off" && !fastIsActive(setting)) return ctx.ui.notify(FAST_USAGE, "warning");
        try {
          await saveFastDefault(setting);
        } catch (error) {
          return ctx.ui.notify(error instanceof Error ? error.message : "Could not save the Fast default.", "warning");
        }
        fastDefault = setting;
        fastOverride = undefined;
        ctx.ui.notify(setting === "on" ? "Codex Fast default on. Priority can use more quota." : setting
          ? `Codex Fast default on until ${setting} 00:00 UTC.` : "Codex Fast default off.", "info");
        await applyFastDefault(ctx);
        updateUsage();
        return;
      }
      if (action) return ctx.ui.notify(FAST_USAGE, "warning");
      if (fastIsActive(fastSetting())) {
        fastOverride = "off";
        stopFast();
        publishFastSetting();
        updateUsage();
        return ctx.ui.notify("Codex Fast off for this session.", "info");
      }
      if (fastIsActive(fastDefault)) {
        fastOverride = undefined;
        await applyFastDefault(ctx);
        updateUsage();
      } else {
        await enableFast(ctx, true);
      }
    },
  });
  pi.on("session_tree", async (_, ctx) => {
    const next = sessionRoute(ctx) ?? defaultRoute ?? automaticRoute(catalog?.routes);
    const changed = next !== route;
    route = next;
    clearAutoAccount();
    if (changed) await applyFastDefault(ctx);
    updateUsage();
  });
  pi.registerCommand("codex-route", {
    description: "Choose the host Codex route for this session",
    handler: async (args, ctx) => {
      try {
        const choices = (await discover(undefined, true)).routes.filter(isRoute);
        if (!choices.length) return ctx.ui.notify("No Codex accounts are ready. Sign in with pi-codex-auth on the host.", "warning");
        const input = args.trim().toLowerCase();
        const selected = input ? choices.find((choice) => choice === input) : undefined;
        if ((input && !selected) || (!input && ctx.mode !== "tui")) {
          return ctx.ui.notify(`Usage: /codex-route ${choices.join(" | ")}`, "info");
        }
        const choice = selected ? { route: selected, save: false } :
          await chooseRoute(ctx, choices, route, await readRouteDefault().catch(() => undefined));
        if (!choice) return;
        if (choice.save) {
          await saveRouteDefault(choice.route);
          defaultRoute = choice.route;
        }
        pi.appendEntry("codex-route", choice.route);
        if (route !== choice.route) {
          clearAutoAccount();
          route = choice.route;
          await applyFastDefault(ctx);
        }
        updateUsage();
        ctx.ui.notify(choice.save ? `Codex route: ${ROUTES[route]} (saved as default)` :
          `Codex route: ${ROUTES[route]} (this session)`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not select a Codex route.", "warning");
      }
    },
  });

  pi.events.on("codex-host:web-search:v1", (event) => {
    const call = event as { query: string; model?: string; numResults?: number; recencyFilter?: string;
      domainFilter?: string[]; signal?: AbortSignal;
      reply: (result: Promise<{ answer: string; results: unknown[] }>) => void };
    if (typeof call?.reply !== "function") return;
    call.reply((async () => {
      const version = sessionVersion;
      const selected = route ?? automaticRoute((await discover(call.signal)).routes);
      if (!selected) throw new Error("Codex search route unavailable. Use /codex-route or log in on the host.");
      const timeout = AbortSignal.timeout(65_000);
      const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
      let res: IncomingMessage;
      try {
        res = await connect(socket, "/v1/search", signal, { route: selected, query: call.query, model: call.model,
          numResults: call.numResults, recencyFilter: call.recencyFilter, domainFilter: call.domainFilter });
      } catch {
        call.signal?.throwIfAborted();
        throw new Error(timeout.aborted ? "Host Codex search timed out." : "Host Codex search socket unavailable.");
      }
      const result = await readJson<{ account?: Account; answer: string; results: unknown[]; error?: string }>(res);
      if (res.statusCode !== 200) throw new Error(result.error ?? "Host Codex search failed.");
      if (selected === "auto" && version === sessionVersion && (result.account === "work" || result.account === "personal")) {
        autoAccount = result.account;
        updateUsage();
      }
      return { answer: result.answer, results: result.results };
    })());
  });

  type ChatOptions = SimpleStreamOptions | ModelsApiStreamOptions<Api>;
  const run = (model: Model<Api>, context: TranscriptContext, options?: ChatOptions, full = false) =>
    lazyStream(model, async () => {
      const version = sessionVersion;
      const tier = full && options && "serviceTier" in options ? options.serviceTier : undefined;
      const fastRequested = fastEnabled() || tier === "priority";
      const selectedRoute = route;
      const available = await discover(options?.signal);
      const selected = selectedRoute ?? automaticRoute(available.routes);
      if (!selected || !available.routes.includes(selected)) {
        throw new Error("Codex route unavailable. Use /codex-route or log in on the host.");
      }
      const data = {
        model: model.id, route: selected, messages: context.messages,
        reasoning: options && "reasoning" in options ? options.reasoning : undefined,
        full: full || undefined,
        reasoningEffort: options && "reasoningEffort" in options ? options.reasoningEffort : undefined,
        reasoningSummary: options && "reasoningSummary" in options ? options.reasoningSummary : undefined,
        textVerbosity: options && "textVerbosity" in options ? options.textVerbosity : undefined,
        transport: options?.transport ?? "auto", websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
        disableContinuation: options?.disableContinuation,
        toolChoice: options && "toolChoice" in options ? options.toolChoice : undefined, temperature: options?.temperature, cacheRetention: options?.cacheRetention,
        sessionId: options?.sessionId && options?.transport !== "sse"
          ? createHmac("sha256", sessionNamespace).update(options.sessionId).digest("hex") : options?.sessionId,
        maxTokens: options?.maxTokens, timeoutMs: options?.timeoutMs,
        maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs,
      };
      const payload = await options?.onPayload?.(data, model);
      if (payload !== undefined && (!payload || typeof payload !== "object" || Array.isArray(payload))) {
        throw new Error("Codex broker payload must be an object.");
      }
      const res = await connect(socket, "/v1/chat", options?.signal, {
        ...(payload ?? data), route: selected, model: model.id, fast: fastRequested, serviceTier: tier,
      });
      try {
        // Older brokers cannot report upstream HTTP status.
        if (res.headers["x-pi-codex-status-events"] !== "1") {
          await options?.onResponse?.({ status: res.statusCode ?? 0, headers: {} }, model);
        }
        if (res.statusCode !== 200) {
          throw new Error((await readJson<{ error: string }>(res)).error);
        }
      } catch (error) {
        res.destroy();
        throw error;
      }
      return (async function* () {
        let pending = "";
        res.setEncoding("utf8");
        try {
          for await (const chunk of res) {
            pending += chunk;
            const lines = pending.split("\n");
            pending = lines.pop()!;
            for (const line of lines) {
              const event = JSON.parse(line) as AssistantMessageEvent | { type: "codex-account"; account: Account } | { type: "codex-status"; status: number };
              if (event.type === "codex-status") {
                await options?.onResponse?.({ status: event.status, headers: {} }, model);
                continue;
              }
              if (event.type === "codex-account") {
                if (selected === "auto" && version === sessionVersion) {
                  autoAccount = event.account;
                  updateUsage();
                }
                continue;
              }
              const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
              message.provider = ID;
              yield event;
              if (event.type === "done" || event.type === "error") return;
            }
          }
          throw new Error("Codex broker stream ended before completion.");
        } finally {
          res.destroy();
        }
      })();
    }, undefined, options?.signal);

  const modelsFor = (list?: Catalog) => list?.models.map((model) => ({ ...model, provider: ID, baseUrl: BASE })) ?? [];
  let models = modelsFor(initial);
  const configured = async (signal?: AbortSignal) =>
    (await discover(signal).catch(() => undefined))?.routes.length;
  const provider: Provider = {
    id: ID, name: "Codex (host)", baseUrl: BASE,
    auth: { apiKey: {
      name: "Host Codex login",
      check: async ({ signal }) => await configured(signal)
        ? { type: "api_key", source: "Host Codex login" } : undefined,
      resolve: async ({ signal }) => await configured(signal)
        ? { auth: AUTH, source: "Host Codex login" } : undefined,
    } },
    getModels: () => models,
    async refreshModels(context) {
      const result = await discover(context.signal, context.force, context.allowNetwork);
      const fresh = modelsFor(result);
      await context.publish({ update: () => { models = fresh; } });
      if (result.warning && context.allowNetwork) throw new Error(result.warning);
    },
    stream: (model, context, options) => run(model, context, options, true), streamSimple: run,
  };
  pi.registerProvider(provider);
}
