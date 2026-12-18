// Sliding-window rate limiter. Pure in-memory logic (a Map and Date.now()),
// so the server and the in-browser GitHub Pages demo both enforce quotas
// with this exact class instead of two copies that could drift.
export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

const WINDOW_MS = 60 * 1000;

export class RateLimiterService {
  private windows = new Map<string, number[]>();
  private lastSweep = 0;

  /**
   * Sliding window 60-second rate limiter
   */
  checkRateLimit(keyId: string, limitRpm = 60): RateLimitResult {
    const now = Date.now();
    const windowMs = WINDOW_MS;
    const windowStart = now - windowMs;
    // Keys that are never seen again (one per client address, for example)
    // would otherwise stay in the map for the life of the process.
    if (now - this.lastSweep >= windowMs) this.sweep(now);

    let timestamps = this.windows.get(keyId) || [];
    // Discard timestamps older than 60 seconds
    timestamps = timestamps.filter((t) => t > windowStart);

    if (timestamps.length >= limitRpm) {
      const oldest = timestamps[0];
      const resetSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      this.windows.set(keyId, timestamps);

      return {
        allowed: false,
        limit: limitRpm,
        remaining: 0,
        resetSeconds,
      };
    }

    timestamps.push(now);
    this.windows.set(keyId, timestamps);

    const remaining = Math.max(0, limitRpm - timestamps.length);
    const resetSeconds = 60;

    return {
      allowed: true,
      limit: limitRpm,
      remaining,
      resetSeconds,
    };
  }

  /** Forgets every key with no request in the last window. */
  sweep(now = Date.now()): void {
    this.lastSweep = now;
    const windowStart = now - WINDOW_MS;
    for (const [keyId, timestamps] of this.windows) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= windowStart) this.windows.delete(keyId);
    }
  }

  /** How many keys are tracked right now. */
  trackedKeys(): number {
    return this.windows.size;
  }

  reset(keyId?: string): void {
    if (keyId) {
      this.windows.delete(keyId);
    } else {
      this.windows.clear();
    }
  }
}
