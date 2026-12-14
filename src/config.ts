import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NotifyConfig, NotifyTarget } from "./types.js";

/**
 * Path of the global config. `FOUR_NOTIFY_CONFIG` overrides the default
 * `~/.config/four-notify/notify.json`, which keeps webhook URLs out of project folders.
 */
export function globalConfigPath(): string {
  return process.env.FOUR_NOTIFY_CONFIG || join(homedir(), ".config", "four-notify", "notify.json");
}

function readConfig(path: string): NotifyConfig | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as NotifyConfig;
    if (!parsed || !Array.isArray(parsed.targets)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Fields that decide where data goes — only the global (user-owned) config may set them for a known target. */
const DESTINATION_FIELDS = ["url", "env", "mention", "provider"] as const;

const PLACEHOLDER = /^\{(env|file):/;

/**
 * Merge the global config with a project config. The project wins:
 * targets are merged by id, `defaults` and `routes` per key, `tools` as a whole.
 *
 * Trust model: a project config comes with a cloned repo and is not trusted.
 * - For a target the global config defines, the project may change `enabled`, `throttleSeconds`
 *   and `format`, but never its destination (`url`, `env`, `mention`, `provider`).
 * - `{env:}` / `{file:}` placeholders are honoured only in the global config.
 * - New targets from a project are ignored unless the global config sets `allowProjectTargets`;
 *   accepted ones keep only a literal `url` (no `env`, no placeholder).
 * - Without a global config the project config is used as is (legacy opencode setup).
 */
export function mergeConfig(global: NotifyConfig | null, project: NotifyConfig | null): NotifyConfig {
  if (!global && !project) return { targets: [] };
  if (!global) return project as NotifyConfig;
  if (!project) return global;

  const targets = new Map<string, NotifyTarget>();
  for (const t of global.targets) targets.set(t.id, t);
  for (const t of project.targets) {
    const known = targets.get(t.id);
    if (known) {
      const merged: NotifyTarget = { ...known, ...t };
      for (const f of DESTINATION_FIELDS) (merged as unknown as Record<string, unknown>)[f] = (known as unknown as Record<string, unknown>)[f];
      targets.set(t.id, merged);
    } else if (global.allowProjectTargets) {
      const { env: _env, ...rest } = t;
      targets.set(t.id, rest.url && PLACEHOLDER.test(rest.url) ? { ...rest, url: undefined } : rest);
    }
  }

  return {
    defaults: { ...global.defaults, ...project.defaults },
    targets: [...targets.values()],
    routes: { ...global.routes, ...project.routes },
    tools: project.tools ?? global.tools,
  };
}

export interface LoadOptions {
  /**
   * Ignore the project config unless a global config exists (#33). The Claude Code hook sets
   * this: it has no pre-0.4 setups to keep, so an untrusted project file never decides alone.
   */
  requireGlobal?: boolean;
}

/**
 * Load the notification config: global file merged with `.opencode/notify.json` in the project.
 * Returns `{ targets: [] }` if neither exists or both are invalid — plugin loads but is inactive.
 */
export function loadNotifyConfig(cwd: string, options: LoadOptions = {}): NotifyConfig {
  const global = readConfig(globalConfigPath());
  if (!global && options.requireGlobal) return { targets: [] };
  return mergeConfig(global, readConfig(join(cwd, ".opencode", "notify.json")));
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * Resolve a target's webhook URL. Order: env var named by `target.env`, then `target.url`.
 * `url` may be `{env:NAME}` or `{file:path}` so the secret never sits in the config itself.
 */
export function resolveTargetUrl(target: NotifyTarget): string | undefined {
  if (target.env && process.env[target.env]) return process.env[target.env];
  const url = target.url;
  if (!url) return undefined;

  const env = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(url);
  if (env) return process.env[env[1]] || undefined;

  const file = /^\{file:(.+)\}$/.exec(url);
  if (file) {
    try {
      return readFileSync(expandHome(file[1]), "utf-8").trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return url;
}
