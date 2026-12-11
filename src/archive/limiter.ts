/**
 * Adaptive Parallelität (AIMD): startet bei `start`, halbiert bei Fehlern/Überlast,
 * erhöht nach `recoverAfter` gesunden Läufen um 1 bis `max`.
 */
export interface LimiterOptions {
  start: number;
  min?: number;
  max: number;
  recoverAfter?: number;
  /** Datasec gilt als überlastet, wenn die mittlere Aufrufdauer > factor × Basislinie. */
  slowFactor?: number;
  now?: () => number;
}

export class AdaptiveLimiter {
  limit: number;
  readonly min: number;
  readonly max: number;
  private active = 0;
  private waiters: Array<() => void> = [];
  private healthy = 0;
  private baseline: number | null = null;
  private readonly recoverAfter: number;
  private readonly slowFactor: number;
  pausedUntil = 0;
  private readonly now: () => number;
  events: Array<{ at: number; limit: number; reason: string }> = [];

  constructor(o: LimiterOptions) {
    this.min = Math.max(1, o.min ?? 1);
    this.max = Math.max(this.min, o.max);
    this.limit = Math.min(this.max, Math.max(this.min, o.start));
    this.recoverAfter = o.recoverAfter ?? 20;
    this.slowFactor = o.slowFactor ?? 2.5;
    this.now = o.now ?? Date.now;
  }

  get running(): number {
    return this.active;
  }

  async acquire(): Promise<void> {
    while (this.active >= this.limit) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.wake();
  }

  private wake(): void {
    while (this.waiters.length && this.active < this.limit) this.waiters.shift()!();
  }

  private set(limit: number, reason: string): void {
    const l = Math.min(this.max, Math.max(this.min, limit));
    if (l !== this.limit) {
      this.limit = l;
      this.events.push({ at: this.now(), limit: l, reason });
      if (this.events.length > 200) this.events.shift();
    }
    this.wake();
  }

  /** Ergebnis eines Laufs melden. avgCallMs = mittlere Datasec-Aufrufdauer dieses Laufs. */
  report(r: { ok: boolean; avgCallMs?: number; throttled?: boolean; retryAfterMs?: number }): void {
    if (r.throttled || !r.ok) {
      this.healthy = 0;
      if (r.retryAfterMs) this.pausedUntil = Math.max(this.pausedUntil, this.now() + r.retryAfterMs);
      this.set(Math.floor(this.limit / 2), r.throttled ? "gedrosselt (429/503)" : "Fehler");
      return;
    }
    if (r.avgCallMs !== undefined && r.avgCallMs > 0) {
      if (this.baseline === null) this.baseline = r.avgCallMs;
      else if (r.avgCallMs > this.baseline * this.slowFactor) {
        this.healthy = 0;
        this.set(this.limit - 1, `langsam (${Math.round(r.avgCallMs)} ms > ${this.slowFactor}× ${Math.round(this.baseline)} ms)`);
        return;
      } else this.baseline = this.baseline * 0.95 + r.avgCallMs * 0.05; // gleitende Basislinie
    }
    this.healthy++;
    if (this.healthy >= this.recoverAfter && this.limit < this.max) {
      this.healthy = 0;
      this.set(this.limit + 1, "erholt");
    }
  }

  /** Wartezeit bis eine Pause (Retry-After) vorbei ist. */
  pauseMs(): number {
    return Math.max(0, this.pausedUntil - this.now());
  }
}
