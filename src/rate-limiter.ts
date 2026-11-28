import { createThrottle } from "@four-bytes/opencode-plugin-lib";

/**
 * In-memory rate limiter — throttle per target ID.
 * Singleton for the plugin process lifetime.
 */
class RateLimiter {
  private throttle = createThrottle();

  /**
   * Returns true if the target can send (outside throttle window).
   * `throttleSeconds <= 0` disables throttling for that target.
   */
  canSend(targetId: string, throttleSeconds: number): boolean {
    if (throttleSeconds <= 0) return true;
    return this.throttle.allow(targetId, { intervalMs: throttleSeconds * 1000 });
  }

  /**
   * Reset throttle for a target (e.g., for testing).
   */
  reset(targetId: string): void {
    this.throttle.reset(targetId);
  }
}

export const rateLimiter = new RateLimiter();
