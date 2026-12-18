import type { Plugin } from "@opencode-ai/plugin";
import { notifySendTool } from "./tools/notify-send.js";
import { createNotificationHooks, type SessionClient } from "./hooks.js";
import { createHerdrProgress } from "./herdr-progress.js";
import { createToast } from "@four-bytes/opencode-plugin-lib";

const FourOpencodeNotification: Plugin = async (ctx) => {
  // Log via opencode SDK (AGENTS.md convention: use client.app.log(), not console.*)
  ctx.client?.app
    ?.log({
      body: {
        service: "four-opencode-notification",
        level: "info",
        message: `Plugin loaded in ${ctx.directory}`,
        extra: { directory: ctx.directory },
      },
    })
    .catch(() => {
      // Silent — never throw from logging
    });

  // Toast helper from plugin-lib — wraps the SDK payload in the required { body } envelope.
  const toast = createToast(ctx.client, "Notification");

  const hooks = createNotificationHooks(toast, { client: ctx.client as unknown as SessionClient });
  const herdrProgress = createHerdrProgress();

  return {
    tool: {
      notify_send: notifySendTool,
    },

    "chat.message": async (input) => {
      try {
        await hooks["chat.message"]({ sessionID: input.sessionID });
      } catch {
        // Silent
      }
    },

    event: async (input) => {
      const { type, properties } = input.event;

      try {
        herdrProgress.onEvent(input.event);
      } catch {
        // Silent — herdr progress never interrupts event handling
      }

      try {
        if (type === "session.idle") {
          await hooks["session.idle"]({ properties });
        } else if (type === "session.error") {
          await hooks["session.error"]({ properties });
        }
      } catch {
        // Silent — never throw from event hooks
      }
    },

    "permission.ask": async (input, output) => {
      try {
        const patterns = input.pattern == null
          ? []
          : Array.isArray(input.pattern)
            ? input.pattern
            : [input.pattern];
        await hooks["permission.asked"]({
          permission: input.type,
          patterns,
        });
      } catch {
        // Silent — never throw from permission hooks
      }
    },

    "tool.execute.after": async (input) => {
      try {
        herdrProgress.onToolAfter({ tool: input.tool, args: input.args });
      } catch {
        // Silent — herdr progress never interrupts tool handling
      }

      try {
        const { tool: toolName, args } = input;
        if (toolName === "notify_send" && args?.summary === true) {
          await hooks["work.finished"]({
            title: (args?.title as string) || "Untitled",
            body: (args?.body as string) || "",
            metadata: (args?.metadata as Record<string, string>) || {},
          });
        }
      } catch {
        // Silent
      }
    },

    // Before, not after: the question tool blocks until the user answers, so "waiting for you"
    // must go out when it starts.
    "tool.execute.before": async (input, output) => {
      try {
        if (input.tool === "question") {
          await hooks["question.asked"]({
            questions: (output?.args?.questions as Array<{ question: string }>) || [],
          });
        }
      } catch {
        // Silent
      }
    },
  };
};

export default FourOpencodeNotification;
