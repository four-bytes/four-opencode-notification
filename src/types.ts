export type Provider = "discord" | "slack" | "msteams" | "generic";

export interface NotifyTarget {
  id: string;
  provider: Provider;
  env?: string;
  url?: string;
  /** Discord only: prepended to warn/error messages, e.g. "<@123456789>" */
  mention?: string;
  enabled?: boolean;
  throttleSeconds?: number;
  format?: "adaptive" | "flat";  // NEW: MS Teams card format (default: "flat")
}

export interface NotifyConfig {
  /** Global config only: also accept targets a project config defines (default false). */
  allowProjectTargets?: boolean;
  defaults?: {
    provider?: Provider;
    throttleSeconds?: number;
    summaryMode?: "brief" | "final";
    include?: string[];
    format?: "adaptive" | "flat";  // NEW
    /** Claude hook: `Stop` notifies only if the turn ran at least this long (default 120) */
    minTurnSeconds?: number;
    /** Max characters of the final answer in a "done" message (default 300) */
    excerptChars?: number;
  };
  targets: NotifyTarget[];
  routes?: Record<string, string[]>;
  tools?: {
    notify_send?: {
      defaultTargets?: string[];
    };
  };
}

export interface NotifyPayload {
  title: string;
  body: string;
  level: "info" | "warn" | "error";
  summary?: boolean;
  metadata?: Record<string, string>;
}
