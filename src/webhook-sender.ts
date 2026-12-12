import { resolveTargetUrl } from "./config.js";
import { formatForProvider } from "./formatters/index.js";
import type { NotifyPayload, NotifyTarget } from "./types.js";

/** Upper bound for one webhook call — a hook or tool never hangs on a dead endpoint. */
export const SEND_TIMEOUT_MS = 4000;

/** Webhook URLs carry their secret in the path — never let one reach a tool result or log. */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, "<url>");
}

interface SendResult {
  success: boolean;
  error?: string;
}

/**
 * Sends a notification payload to a webhook URL.
 * URL: env var `target.env` first, then `target.url` (`{env:NAME}` / `{file:path}` resolved).
 * Never throws — always returns structured result.
 */
export class WebhookSender {
  async send(target: NotifyTarget, payload: NotifyPayload): Promise<SendResult> {
    const url = resolveTargetUrl(target);

    if (!url) {
      return {
        success: false,
        error: target.env
          ? `env var ${target.env} not set and no url for target ${target.id}`
          : `no webhook URL for target ${target.id}`,
      };
    }

    try {
      const formatPreference = target.format ?? "flat";
      const body = formatForProvider(target.provider, payload, formatPreference, target.mention);

      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          success: false,
          error: `HTTP ${response.status}: ${redactUrls(text.slice(0, 200))}`,
        };
      }

      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: redactUrls(message) };
    }
  }
}

export const webhookSender = new WebhookSender();
