/**
 * Shared core for both worlds (opencode plugin, Claude Code hook): decides whether an event is
 * worth a notification and builds the payload. The adapters only translate their native events
 * into `CoreEvent` and send the result via `sendToRoutes`.
 */
import type { NotifyConfig, NotifyPayload } from "./types.js";

export type AgentName = "Claude" | "opencode";

export type CoreEvent =
  | { kind: "permission"; detail: string }
  | { kind: "input"; detail?: string }
  | { kind: "turn.end"; durationMs: number | undefined; lastMessage?: string }
  | { kind: "error"; detail: string; code?: string };

/** Route names shared by both worlds — the config uses these keys. */
export const ROUTES = {
  permission: "permission.asked",
  input: "input.waiting",
  done: "session.idle",
  error: "session.error",
} as const;

/** Older route names that still receive the event. */
export const ROUTE_ALIASES: Record<string, string[]> = {
  [ROUTES.input]: ["question.asked"],
};

export interface CoreContext {
  agent: AgentName;
  project: string;
  config: NotifyConfig;
}

export interface Decision {
  route: string;
  payload: NotifyPayload;
}

export function excerpt(text: string | undefined, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/** Returns what to send for an event, or null when it is not worth a message. */
export function decide(event: CoreEvent, ctx: CoreContext): Decision | null {
  const { agent, project, config } = ctx;
  const metadata: Record<string, string> = { project };

  switch (event.kind) {
    case "permission":
      return {
        route: ROUTES.permission,
        payload: {
          title: `${agent} needs permission — ${project}`,
          body: excerpt(event.detail, 300) || "Permission requested",
          level: "warn",
          metadata,
        },
      };
    case "input":
      return {
        route: ROUTES.input,
        payload: {
          title: `${agent} is waiting for you — ${project}`,
          body: excerpt(event.detail, 300) || "Waiting for your input",
          level: "warn",
          metadata,
        },
      };
    case "turn.end": {
      // Unknown start (plugin loaded mid-turn) or a short turn: stay quiet rather than spam.
      if (event.durationMs === undefined || !Number.isFinite(event.durationMs)) return null;
      const minMs = (config.defaults?.minTurnSeconds ?? 120) * 1000;
      if (event.durationMs < minMs) return null;
      return {
        route: ROUTES.done,
        payload: {
          title: `${agent} finished — ${project}`,
          body: excerpt(event.lastMessage, config.defaults?.excerptChars ?? 300) || "Turn complete",
          level: "info",
          summary: true,
          metadata: { ...metadata, duration: formatDuration(event.durationMs) },
        },
      };
    }
    case "error":
      return {
        route: ROUTES.error,
        payload: {
          title: `${agent} stopped with an error — ${project}`,
          body: excerpt(event.detail, 300) || "Unknown error",
          level: "error",
          metadata: event.code ? { ...metadata, error: event.code } : metadata,
        },
      };
  }
}
