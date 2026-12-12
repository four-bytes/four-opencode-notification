/**
 * opencode adapter: translates opencode events into `CoreEvent`s and sends via the shared core.
 * Same behaviour as the Claude Code hook (`claude-hook.ts`): min turn duration, answer excerpt,
 * child sessions ignored, "waiting for you" on questions.
 */
import { loadNotifyConfig } from "./config.js";
import { decide, ROUTE_ALIASES, type CoreEvent } from "./core.js";
import { webhookSender } from "./webhook-sender.js";
import { PRIORITY_EVENTS, rateLimiter, throttleKey, type RateLimiter } from "./rate-limiter.js";
import { MemoryTurnStore, type TurnStore } from "./turns.js";
import type { NotifyConfig, NotifyPayload, NotifyTarget } from "./types.js";

type ToastFn = (message: string, variant?: "info" | "success" | "warning" | "error", title?: string) => void;

/**
 * Send a payload to every target routed for `eventName` (and its legacy aliases).
 * Throttled per target and event; priority events (permission, error) are never throttled.
 * Returns the number delivered.
 */
export async function sendToRoutes(
  config: NotifyConfig,
  eventName: string,
  payload: NotifyPayload,
  limiter: RateLimiter = rateLimiter,
): Promise<number> {
  const routeIds = [
    ...(config.routes?.[eventName] ?? []),
    ...(ROUTE_ALIASES[eventName] ?? []).flatMap((alias) => config.routes?.[alias] ?? []),
  ].filter((id, i, all) => all.indexOf(id) === i);
  if (routeIds.length === 0) return 0;
  let sent = 0;

  const targetMap = new Map<string, NotifyTarget>(
    config.targets.map((t) => [t.id, t]),
  );

  const throttleSecs = config.defaults?.throttleSeconds ?? 120;

  for (const tid of routeIds) {
    const target = targetMap.get(tid);
    if (!target || target.enabled === false) continue;

    const targetThrottle = PRIORITY_EVENTS.has(eventName) ? 0 : (target.throttleSeconds ?? throttleSecs);
    if (!limiter.canSend(throttleKey(tid, eventName), targetThrottle)) continue;

    const result = await webhookSender.send(target, payload).catch(() => ({ success: false }));
    if (result.success) sent++;
  }
  return sent;
}

/** The slice of the opencode SDK client this adapter uses — everything is optional and best effort. */
export interface SessionClient {
  session?: {
    get?: (opts: { path: { id: string } }) => Promise<{ data?: { parentID?: string } } | undefined>;
    messages?: (opts: { path: { id: string } }) => Promise<{
      data?: Array<{ info?: { role?: string }; parts?: Array<{ type?: string; text?: string }> }>;
    } | undefined>;
  };
}

export interface HookOptions {
  client?: SessionClient;
  turns?: TurnStore;
  now?: () => number;
}

async function isChildSession(client: SessionClient | undefined, sessionID: string): Promise<boolean> {
  try {
    const res = await client?.session?.get?.({ path: { id: sessionID } });
    return Boolean(res?.data?.parentID);
  } catch {
    return false;
  }
}

async function lastAssistantText(client: SessionClient | undefined, sessionID: string): Promise<string | undefined> {
  try {
    const res = await client?.session?.messages?.({ path: { id: sessionID } });
    const messages = res?.data ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].info?.role !== "assistant") continue;
      const text = (messages[i].parts ?? [])
        .filter((p) => p.type === "text" && p.text)
        .map((p) => p.text)
        .join("\n");
      if (text) return text;
    }
  } catch {
    // no excerpt then
  }
  return undefined;
}

export function createNotificationHooks(toast: ToastFn, options: HookOptions = {}) {
  const turns = options.turns ?? new MemoryTurnStore();
  const now = options.now ?? Date.now;

  async function dispatch(event: CoreEvent, toastText: string, variant: "info" | "success" | "warning" | "error"): Promise<void> {
    const cwd = process.cwd();
    const config = loadNotifyConfig(cwd);
    if (config.targets.length === 0) return;
    const decision = decide(event, { agent: "opencode", project: cwd.split("/").pop() || cwd, config });
    if (!decision) return;
    const sent = await sendToRoutes(config, decision.route, decision.payload);
    if (sent > 0) toast(toastText, variant, "Notification");
  }

  return {
    /** A user message starts a turn. */
    "chat.message": async (event: { sessionID: string }) => {
      turns.start(event.sessionID, now());
    },

    /** Manual summary via notify_send(summary: true) — unchanged, no duration filter. */
    "work.finished": async (event: {
      title: string;
      body: string;
      metadata?: Record<string, string>;
    }) => {
      const cwd = process.cwd();
      const config = loadNotifyConfig(cwd);

      if (!config.routes?.["work.finished"]) return;

      await sendToRoutes(config, "work.finished", {
        title: `Work finished: ${event.title}`,
        body: event.body,
        level: "info",
        summary: true,
        metadata: {
          project: cwd.split("/").pop() || cwd,
          ...(event.metadata || {}),
        },
      });

      toast("Webhook sent — work finished", "success", "Notification");
    },

    /** The question tool means the agent waits for the user. */
    "question.asked": async (event: {
      questions: Array<{ question: string }>;
    }) => {
      const question = (event.questions?.[0]?.question || "").slice(0, 200);
      await dispatch({ kind: "input", detail: question }, "Webhook sent — waiting for you", "warning");
    },

    "session.idle": async (event: {
      properties?: { sessionID?: string };
    }) => {
      const sessionID = event.properties?.sessionID;
      if (!sessionID) return;
      const durationMs = turns.end(sessionID, now());
      if (await isChildSession(options.client, sessionID)) return;
      const lastMessage = durationMs === undefined ? undefined : await lastAssistantText(options.client, sessionID);
      await dispatch({ kind: "turn.end", durationMs, lastMessage }, "Webhook sent — session completed", "success");
    },

    "session.error": async (event: {
      properties?: {
        sessionID?: string;
        error?: { message?: string; name?: string };
      };
    }) => {
      const errorMsg =
        event.properties?.error?.message ||
        event.properties?.error?.name ||
        "Unknown error";
      await dispatch({ kind: "error", detail: errorMsg, code: event.properties?.error?.name }, `Webhook sent — ${errorMsg.substring(0, 60)}`, "error");
    },

    "permission.asked": async (event: {
      permission?: string;
      patterns?: string[];
    }) => {
      const command = event.permission || "unknown";
      const patterns = event.patterns?.length ? `: ${event.patterns.join(", ")}` : "";
      await dispatch({ kind: "permission", detail: `${command}${patterns}` }, `Webhook sent — permission: ${command}`, "warning");
    },
  };
}
