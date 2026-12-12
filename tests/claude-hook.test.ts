import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { excerpt, formatDuration, handleHook, type HookDeps } from "../src/claude-hook.js";
import { sendToRoutes } from "../src/hooks.js";
import { RateLimiter, throttleKey } from "../src/rate-limiter.js";
import type { NotifyConfig, NotifyPayload } from "../src/types.js";

const config: NotifyConfig = {
  defaults: { throttleSeconds: 120, minTurnSeconds: 120, excerptChars: 40 },
  targets: [
    { id: "teams", provider: "msteams", url: "https://example.test/teams", format: "adaptive" },
    { id: "discord", provider: "discord", url: "https://example.test/discord", mention: "<@1>" },
  ],
  routes: {
    "permission.asked": ["teams", "discord"],
    "input.waiting": ["discord"],
    "session.idle": ["teams", "discord"],
    "session.error": ["discord"],
  },
};

describe("Claude hook", () => {
  let stateDir: string;
  let clock: number;
  let calls: Array<{ event: string; payload: NotifyPayload }>;
  let deps: HookDeps;

  beforeEach(() => {
    stateDir = join(tmpdir(), `notify-hook-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    clock = 1_000_000;
    calls = [];
    deps = {
      now: () => clock,
      stateDir,
      loadConfig: () => config,
      send: async (_cfg, event, payload) => {
        calls.push({ event, payload });
        return 1;
      },
    };
  });

  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  const base = { session_id: "s1", cwd: "/home/u/my-project" };

  test("permission_prompt → permission.asked with project in the title", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }, deps);
    expect(r.event).toBe("permission.asked");
    expect(calls[0].payload.level).toBe("warn");
    expect(calls[0].payload.title).toContain("my-project");
    expect(calls[0].payload.body).toContain("Bash");
  });

  test("idle_prompt → input.waiting", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Notification", notification_type: "idle_prompt" }, deps);
    expect(r.event).toBe("input.waiting");
  });

  test("unknown notification types are ignored", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Notification", notification_type: "auth_success" }, deps);
    expect(r.event).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("message text fallback when notification_type is missing", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Notification", message: "Claude is waiting for your input" }, deps);
    expect(r.event).toBe("input.waiting");
  });

  test("short turn: Stop sends nothing", async () => {
    await handleHook({ ...base, hook_event_name: "UserPromptSubmit" }, deps);
    clock += 30_000;
    const r = await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: "done" }, deps);
    expect(r.sent).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("long turn: Stop sends one message with excerpt and duration", async () => {
    await handleHook({ ...base, hook_event_name: "UserPromptSubmit" }, deps);
    clock += 185_000;
    const answer = "Migration finished. All 42 tests are green and the PR is ready for review now.";
    const r = await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: answer }, deps);
    expect(r.event).toBe("session.idle");
    expect(calls).toHaveLength(1);
    expect(calls[0].payload.body.length).toBeLessThanOrEqual(40);
    expect(calls[0].payload.body.endsWith("…")).toBe(true);
    expect(calls[0].payload.metadata?.duration).toBe("3m 05s");
  });

  test("Stop without a recorded turn start stays quiet", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Stop", last_assistant_message: "x" }, deps);
    expect(r.sent).toBe(0);
  });

  test("Stop with stop_hook_active is ignored", async () => {
    await handleHook({ ...base, hook_event_name: "UserPromptSubmit" }, deps);
    clock += 500_000;
    const r = await handleHook({ ...base, hook_event_name: "Stop", stop_hook_active: true }, deps);
    expect(r.sent).toBe(0);
  });

  test("turn start survives across processes (state file)", async () => {
    await handleHook({ ...base, hook_event_name: "UserPromptSubmit" }, deps);
    const turns = JSON.parse(readFileSync(join(stateDir, "turns.json"), "utf-8"));
    expect(turns.s1).toBe(1_000_000);
  });

  test("StopFailure → session.error", async () => {
    const r = await handleHook({ ...base, hook_event_name: "StopFailure", error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" }, deps);
    expect(r.event).toBe("session.error");
    expect(calls[0].payload.level).toBe("error");
    expect(calls[0].payload.metadata?.error).toBe("rate_limit");
  });

  test("subagent events are ignored", async () => {
    const r = await handleHook({ ...base, hook_event_name: "Notification", notification_type: "permission_prompt", agent_id: "a1" }, deps);
    expect(r.sent).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("no config: nothing happens, no state written", async () => {
    deps.loadConfig = () => ({ targets: [] });
    const r = await handleHook({ ...base, hook_event_name: "Notification", notification_type: "permission_prompt" }, deps);
    expect(r.sent).toBe(0);
    expect(existsSync(join(stateDir, "throttle.json"))).toBe(false);
  });
});

describe("helpers", () => {
  test("excerpt collapses whitespace and cuts with an ellipsis", () => {
    expect(excerpt("a\n\n  b", 10)).toBe("a b");
    expect(excerpt("abcdefghijk", 5)).toBe("abcd…");
    expect(excerpt(undefined, 5)).toBe("");
  });

  test("formatDuration", () => {
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(605_000)).toBe("10m 05s");
  });
});

describe("Per-event throttle", () => {
  test("a permission prompt right after a 'done' on the same target is delivered", async () => {
    const limiter = new RateLimiter();
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const cfg: NotifyConfig = {
      defaults: { throttleSeconds: 120 },
      targets: [{ id: "t", provider: "generic", url: `http://localhost:${server.port}/` }],
      routes: { "session.idle": ["t"], "permission.asked": ["t"] },
    };
    try {
      const payload: NotifyPayload = { title: "x", body: "y", level: "info" };
      expect(await sendToRoutes(cfg, "session.idle", payload, limiter)).toBe(1);
      expect(await sendToRoutes(cfg, "session.idle", payload, limiter)).toBe(0);
      expect(await sendToRoutes(cfg, "permission.asked", payload, limiter)).toBe(1);
      expect(await sendToRoutes(cfg, "permission.asked", payload, limiter)).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("file-backed windows survive a new limiter instance", () => {
    const dir = join(tmpdir(), `notify-throttle-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "throttle.json");
    expect(new RateLimiter(path).canSend(throttleKey("t", "e"), 60, 1000)).toBe(true);
    expect(new RateLimiter(path).canSend(throttleKey("t", "e"), 60, 2000)).toBe(false);
    expect(new RateLimiter(path).canSend(throttleKey("t", "e"), 60, 62_000)).toBe(true);
    writeFileSync(path, "corrupt");
    expect(new RateLimiter(path).canSend(throttleKey("t", "e"), 60, 63_000)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("reset of a bare target id clears all its event windows", () => {
    const limiter = new RateLimiter();
    limiter.canSend(throttleKey("t", "a"), 60);
    limiter.canSend(throttleKey("t", "b"), 60);
    limiter.reset("t");
    expect(limiter.canSend(throttleKey("t", "a"), 60)).toBe(true);
    expect(limiter.canSend(throttleKey("t", "b"), 60)).toBe(true);
  });
});
