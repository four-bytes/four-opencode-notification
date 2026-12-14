#!/usr/bin/env bun
/**
 * Claude Code adapter: reads one hook event as JSON on stdin, translates it into a `CoreEvent`
 * and sends via the shared core. Always exits 0 and prints nothing — stdout of a
 * UserPromptSubmit hook would land in Claude's context.
 *
 *   UserPromptSubmit                                    → turn start (no send)
 *   Notification permission_prompt                      → permission
 *   Notification idle_prompt / elicitation / needs input → input
 *   Stop                                                → turn.end (core filters by duration)
 *   StopFailure                                         → error
 *   anything from a subagent (agent_id)                 → ignored
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { loadNotifyConfig } from "./config.js";
import { decide, type CoreEvent } from "./core.js";
import { sendToRoutes } from "./hooks.js";
import { RateLimiter } from "./rate-limiter.js";
import { FileTurnStore } from "./turns.js";
import type { NotifyConfig } from "./types.js";

export { excerpt, formatDuration } from "./core.js";

export interface ClaudeHookInput {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  agent_id?: string;
  notification_type?: string;
  message?: string;
  title?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  error?: string;
}

export interface HookDeps {
  now: () => number;
  stateDir: string;
  loadConfig: (cwd: string) => NotifyConfig;
  send: typeof sendToRoutes;
}

export interface HookResult {
  event?: string;
  sent: number;
}

export function defaultStateDir(): string {
  return process.env.CLAUDE_PLUGIN_DATA || join(homedir(), ".cache", "four-notify");
}

function notificationKind(input: ClaudeHookInput): "permission" | "input" | null {
  const type = input.notification_type;
  if (type === "permission_prompt") return "permission";
  if (type === "idle_prompt" || type === "elicitation_dialog" || type === "agent_needs_input") return "input";
  if (type) return null;
  // Older Claude Code versions send no notification_type: fall back to the message text.
  const msg = input.message ?? "";
  if (/permission/i.test(msg)) return "permission";
  if (/waiting for your input/i.test(msg)) return "input";
  return null;
}

export async function handleHook(input: ClaudeHookInput, deps: HookDeps): Promise<HookResult> {
  if (input.agent_id) return { sent: 0 };

  const cwd = input.cwd || process.cwd();
  const session = input.session_id || "unknown";
  const turns = new FileTurnStore(join(deps.stateDir, "turns.json"));
  const now = deps.now();
  let event: CoreEvent | undefined;

  switch (input.hook_event_name) {
    case "UserPromptSubmit":
      turns.start(session, now);
      return { sent: 0 };
    case "Notification": {
      const kind = notificationKind(input);
      if (kind === "permission") event = { kind: "permission", detail: input.message || "" };
      else if (kind === "input") event = { kind: "input", detail: input.message };
      break;
    }
    case "Stop":
      if (input.stop_hook_active) return { sent: 0 };
      // Always clear the stamp, even when nothing is configured.
      event = { kind: "turn.end", durationMs: turns.end(session, now), lastMessage: input.last_assistant_message };
      break;
    case "StopFailure":
      event = { kind: "error", detail: input.last_assistant_message || input.error || "", code: input.error };
      break;
  }
  if (!event) return { sent: 0 };

  const config = deps.loadConfig(cwd);
  if (config.targets.length === 0) return { sent: 0 };

  const decision = decide(event, { agent: "Claude", project: basename(cwd) || cwd, config });
  if (!decision) return { sent: 0 };

  const limiter = new RateLimiter(join(deps.stateDir, "throttle.json"));
  const sent = await deps.send(config, decision.route, decision.payload, limiter);
  return { event: decision.route, sent };
}

async function main(): Promise<void> {
  try {
    const raw = await Bun.stdin.text();
    if (!raw.trim()) return;
    await handleHook(JSON.parse(raw) as ClaudeHookInput, {
      now: Date.now,
      stateDir: defaultStateDir(),
      loadConfig: (cwd) => loadNotifyConfig(cwd, { requireGlobal: true }),
      send: sendToRoutes,
    });
  } catch {
    // A notifier must never disturb the session.
  }
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
