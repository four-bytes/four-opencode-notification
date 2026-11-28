import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import FourOpencodeNotification from "../src/four-opencode-notification.js";
import { rateLimiter } from "../src/rate-limiter.js";
import { webhookSender } from "../src/webhook-sender.js";

describe("TUI toast payload", () => {
  const origCwd = process.cwd;
  let testDir: string;
  let toastCalls: Array<{ body?: Record<string, unknown> }>;
  let originalSend: typeof webhookSender.send;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      "notify-toast-test-" + Date.now() + "-" + Math.random().toString(36).slice(2),
    );
    mkdirSync(join(testDir, ".opencode"), { recursive: true });
    writeFileSync(
      join(testDir, ".opencode", "notify.json"),
      JSON.stringify({
        targets: [{ id: "toast-target", provider: "generic", env: "NOTIFY_TOAST_TEST_ENV" }],
        routes: { "session.idle": ["toast-target"] },
        defaults: { throttleSeconds: 0 },
      }),
      "utf-8",
    );

    toastCalls = [];
    rateLimiter.reset("toast-target");
    originalSend = webhookSender.send;
    webhookSender.send = async () => ({ success: true });
    process.cwd = () => testDir;
  });

  afterEach(() => {
    process.cwd = origCwd;
    webhookSender.send = originalSend;
    rmSync(testDir, { recursive: true, force: true });
  });

  test("wraps the showToast payload in { body }", async () => {
    const client = {
      app: { log: async () => ({}) },
      tui: {
        showToast: async (arg: { body?: Record<string, unknown> }) => {
          toastCalls.push(arg);
        },
      },
    };

    const plugin = await FourOpencodeNotification({
      client,
      directory: testDir,
    } as unknown as Parameters<typeof FourOpencodeNotification>[0]);

    await plugin.event?.({ event: { type: "session.idle", properties: {} } } as never);

    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0]).toEqual({
      body: {
        message: "Webhook sent — session completed",
        variant: "success",
        title: "Notification",
      },
    });
  });
});
