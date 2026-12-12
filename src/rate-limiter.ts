import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Events that are never throttled: someone is waiting, or something broke. */
export const PRIORITY_EVENTS = new Set(["permission.asked", "session.error"]);

/** Throttle key: one window per target and event, so a "done" never swallows a permission prompt. */
export function throttleKey(targetId: string, eventName: string): string {
  return `${targetId}:${eventName}`;
}

/**
 * Rate limiter keyed by string (see `throttleKey`).
 * In-memory by default; with `statePath` the windows survive across processes (hook CLI).
 */
export class RateLimiter {
  private last = new Map<string, number>();

  constructor(private readonly statePath?: string) {
    if (statePath && existsSync(statePath)) {
      try {
        const raw = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, number>;
        for (const [k, v] of Object.entries(raw)) if (typeof v === "number") this.last.set(k, v);
      } catch {
        // corrupt state: start empty
      }
    }
  }

  /**
   * Returns true if the key can send (outside its window) and records the send.
   * `throttleSeconds <= 0` disables throttling.
   */
  canSend(key: string, throttleSeconds: number, now: number = Date.now()): boolean {
    if (throttleSeconds <= 0) return true;
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < throttleSeconds * 1000) return false;
    this.last.set(key, now);
    this.persist(now);
    return true;
  }

  /** Reset a key, and every `key:*` derived from it (a bare target id resets all its events). */
  reset(key: string): void {
    for (const k of [...this.last.keys()]) {
      if (k === key || k.startsWith(`${key}:`)) this.last.delete(k);
    }
    this.persist(Date.now());
  }

  private persist(now: number): void {
    if (!this.statePath) return;
    // Drop windows older than a day so the file stays small.
    for (const [k, v] of this.last) if (now - v > 86_400_000) this.last.delete(k);
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.last)));
      renameSync(tmp, this.statePath);
    } catch {
      // state is best effort
    }
  }
}

/** Process-wide limiter for the opencode plugin. */
export const rateLimiter = new RateLimiter();
