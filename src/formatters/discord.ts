import type { NotifyPayload } from "../types.js";

/**
 * Discord webhook formatter — returns Discord webhook JSON with embeds.
 * `content` carries only the title (the push preview) and, for warn/error, the optional mention;
 * the body lives in the embed alone.
 */
export function format(payload: NotifyPayload, mention?: string): object {
  const color = levelColor(payload.level);
  const timestamp = new Date().toISOString();
  const ping = mention && payload.level !== "info" ? `${mention} ` : "";

  return {
    content: `${ping}**${payload.title}**`,
    embeds: [
      {
        title: payload.title,
        description: payload.body,
        color,
        timestamp,
        fields: metadataFields(payload.metadata),
        footer: payload.summary
          ? { text: "Session summary (final)" }
          : undefined,
      },
    ],
  };
}

function levelColor(level: string): number {
  switch (level) {
    case "error":
      return 0xff0000;
    case "warn":
      return 0xffa500;
    case "info":
      return 0x00ff00;
    default:
      return 0x808080;
  }
}

function metadataFields(metadata?: Record<string, string>): Array<{ name: string; value: string }> {
  if (!metadata) return [];
  return Object.entries(metadata).map(([name, value]) => ({ name, value }));
}
