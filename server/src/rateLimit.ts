/**
 * Sliding-window rate limiter keyed by user/match.
 * Default for fan chat: 5 messages per 10 seconds.
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    const cutoff = now - this.windowMs;
    const prev = this.buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const retryAfterMs = Math.max(0, oldest + this.windowMs - now);
      this.buckets.set(key, active);
      return { allowed: false, retryAfterMs };
    }

    active.push(now);
    this.buckets.set(key, active);
    return { allowed: true, retryAfterMs: 0 };
  }
}
