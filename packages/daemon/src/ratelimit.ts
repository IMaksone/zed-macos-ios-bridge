/**
 * Bruteforce protection: in-memory limiter for repeated auth failures.
 *
 * Sliding window per client key (remote IP): after `maxFailures` failed
 * authorizations within `windowMs` the key is blocked for `blockMs`.
 * A successful authorization clears the key.
 */
export interface AuthFailureLimiterOptions {
  /** Failure-counting window (default 60s). */
  windowMs?: number;
  /** Failures within the window before blocking (default 10). */
  maxFailures?: number;
  /** Block duration after the threshold is reached (default 300s). */
  blockMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

interface Entry {
  windowStart: number;
  failures: number;
  blockedUntil: number;
}

export interface LimiterState {
  blocked: boolean;
  /** Seconds until the block expires (0 when not blocked). */
  retryAfterSec: number;
}

export class AuthFailureLimiter {
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly blockMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();

  constructor(opts: AuthFailureLimiterOptions = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxFailures = opts.maxFailures ?? 10;
    this.blockMs = opts.blockMs ?? 300_000;
    this.now = opts.now ?? (() => Date.now());
  }

  check(key: string): LimiterState {
    const entry = this.entries.get(key);
    if (!entry) return { blocked: false, retryAfterSec: 0 };
    const remaining = entry.blockedUntil - this.now();
    if (remaining > 0) {
      return { blocked: true, retryAfterSec: Math.ceil(remaining / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  /** Record a failed authorization. Blocks the key when the threshold is hit. */
  onFailure(key: string): void {
    const now = this.now();
    const prev = this.entries.get(key);
    const inWindow = prev !== undefined && now - prev.windowStart < this.windowMs;
    const failures = inWindow ? prev.failures + 1 : 1;
    const windowStart = inWindow ? prev.windowStart : now;
    if (failures >= this.maxFailures) {
      // block and reset the counter so the post-block window starts fresh
      this.entries.set(key, { windowStart: now, failures: 0, blockedUntil: now + this.blockMs });
    } else {
      this.entries.set(key, { windowStart, failures, blockedUntil: 0 });
    }
  }

  /** Successful authorization: clear the key entirely. */
  reset(key: string): void {
    this.entries.delete(key);
  }

  /** Drop expired entries; call periodically to keep the map bounded. */
  cleanup(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      const stale = entry.blockedUntil <= now && now - entry.windowStart >= this.windowMs;
      if (stale) this.entries.delete(key);
    }
  }
}
