import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNotificationHooks, type SessionClient } from "../src/hooks.js";
import { webhookSender, redactUrls } from "../src/webhook-sender.js";
import type { NotifyPayload } from "../src/types.js";

describe("opencode adapter — same behaviour as the Claude hook", () => {
  const origCwd = process.cwd;
  const originalSend = webhookSender.send;
  let dir: string;
  let clock: number;
  let sent: NotifyPayload[];

  const client = (parentID?: string): SessionClient => ({
    session: {
      get: async () => ({ data: { parentID } }),
      messages: async () => ({
        data: [
          { info: { role: "user" }, parts: [{ type: "text", text: "do it" }] },
          { info: { role: "assistant" }, parts: [{ type: "tool", text: "ignored" }, { type: "text", text: "Done: 3 files changed,\n tests green." }] },
        ],
      }),
    },
  });

  beforeEach(() => {
    dir = join(tmpdir(), `notify-parity-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(dir, ".opencode"), { recursive: true });
    writeFileSync(join(dir, ".opencode", "notify.json"), JSON.stringify({
      defaults: { throttleSeconds: 0, minTurnSeconds: 120 },
      targets: [{ id: "t", provider: "generic", url: "https://example.test/x" }],
      routes: { "session.idle": ["t"], "input.waiting": ["t"] },
    }));
    process.cwd = () => dir;
    clock = 0;
    sent = [];
    webhookSender.send = async (_t, payload) => {
      sent.push(payload);
      return { success: true };
    };
  });

  afterEach(() => {
    process.cwd = origCwd;
    webhookSender.send = originalSend;
    rmSync(dir, { recursive: true, force: true });
  });

  const hooks = (c: SessionClient) => createNotificationHooks(() => {}, { client: c, now: () => clock });

  test("short turn sends nothing", async () => {
    const h = hooks(client());
    await h["chat.message"]({ sessionID: "s" });
    clock += 30_000;
    await h["session.idle"]({ properties: { sessionID: "s" } });
    expect(sent).toHaveLength(0);
  });

  test("long turn sends 'finished' with the last assistant text and duration", async () => {
    const h = hooks(client());
    await h["chat.message"]({ sessionID: "s" });
    clock += 200_000;
    await h["session.idle"]({ properties: { sessionID: "s" } });
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe(`opencode finished — ${dir.split("/").pop()}`);
    expect(sent[0].body).toBe("Done: 3 files changed, tests green.");
    expect(sent[0].metadata?.duration).toBe("3m 20s");
  });

  test("idle without a turn start sends nothing", async () => {
    await hooks(client())["session.idle"]({ properties: { sessionID: "s" } });
    expect(sent).toHaveLength(0);
  });

  test("child sessions (subagents) are ignored", async () => {
    const h = hooks(client("parent-1"));
    await h["chat.message"]({ sessionID: "child" });
    clock += 500_000;
    await h["session.idle"]({ properties: { sessionID: "child" } });
    expect(sent).toHaveLength(0);
  });

  test("question tool → input.waiting route", async () => {
    await hooks(client())["question.asked"]({ questions: [{ question: "Merge now?" }] });
    expect(sent).toHaveLength(1);
    expect(sent[0].level).toBe("warn");
    expect(sent[0].body).toBe("Merge now?");
  });
});

describe("redactUrls", () => {
  test("removes webhook URLs from error text", () => {
    expect(redactUrls("fetch failed: https://discord.com/api/webhooks/1/SECRET-token (ECONNRESET)"))
      .toBe("fetch failed: <url> (ECONNRESET)");
    expect(redactUrls("no url here")).toBe("no url here");
  });
});
