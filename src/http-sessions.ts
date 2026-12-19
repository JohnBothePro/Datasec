/**
 * In-memory HTTP MCP session registry with idle TTL, max-session cap,
 * periodic sweep, and orderly close of transport + server instances.
 */

export const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_SESSIONS = 128;
export const DEFAULT_SESSION_SWEEP_INTERVAL_MS = 60_000;

export interface Closeable {
  close(): Promise<void> | void;
}

export interface SessionLimits {
  idleTtlMs: number;
  maxSessions: number;
  sweepIntervalMs: number;
}

export interface SessionEntry<
  TTransport extends Closeable = Closeable,
  TServer extends Closeable = Closeable,
> {
  id: string;
  transport: TTransport;
  server: TServer;
  lastActivity: number;
  createdAt: number;
}

export interface SessionRegistryOptions {
  idleTtlMs: number;
  maxSessions: number;
  now?: () => number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function readSessionLimits(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): SessionLimits {
  return {
    idleTtlMs: parsePositiveInt(env.MCP_SESSION_IDLE_TTL_MS, DEFAULT_SESSION_IDLE_TTL_MS),
    maxSessions: parsePositiveInt(env.MCP_MAX_SESSIONS, DEFAULT_MAX_SESSIONS),
    sweepIntervalMs: parsePositiveInt(
      env.MCP_SESSION_SWEEP_INTERVAL_MS,
      DEFAULT_SESSION_SWEEP_INTERVAL_MS
    ),
  };
}

async function safeClose(target: Closeable | undefined): Promise<void> {
  if (!target) return;
  try {
    await target.close();
  } catch {
    /* session already gone */
  }
}

export class SessionRegistry<
  TTransport extends Closeable = Closeable,
  TServer extends Closeable = Closeable,
> {
  private readonly sessions = new Map<string, SessionEntry<TTransport, TServer>>();
  private readonly idleTtlMs: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private sweeper: NodeJS.Timeout | undefined;

  constructor(opts: SessionRegistryOptions) {
    this.idleTtlMs = opts.idleTtlMs;
    this.maxSessions = opts.maxSessions;
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.sessions.size;
  }

  get(id: string): SessionEntry<TTransport, TServer> | undefined {
    return this.sessions.get(id);
  }

  touch(id: string): void {
    const entry = this.sessions.get(id);
    if (entry) entry.lastActivity = this.now();
  }

  /** Insert immediately so the next request can find the session. */
  register(id: string, transport: TTransport, server: TServer): void {
    const ts = this.now();
    this.sessions.set(id, {
      id,
      transport,
      server,
      lastActivity: ts,
      createdAt: ts,
    });
  }

  async prepareForNewSession(): Promise<void> {
    await this.sweep();
    await this.evictUntilBelowCap();
  }

  async add(id: string, transport: TTransport, server: TServer): Promise<void> {
    await this.prepareForNewSession();
    this.register(id, transport, server);
  }

  async remove(id: string): Promise<void> {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.sessions.delete(id);
    await safeClose(entry.transport);
    await safeClose(entry.server);
  }

  /** Drop sessions whose lastActivity is older than the idle TTL. */
  async sweep(): Promise<string[]> {
    const cutoff = this.now() - this.idleTtlMs;
    const expired: string[] = [];
    for (const entry of this.sessions.values()) {
      if (entry.lastActivity <= cutoff) expired.push(entry.id);
    }
    for (const id of expired) {
      await this.remove(id);
    }
    return expired;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      await this.remove(id);
    }
  }

  startSweeper(intervalMs: number): NodeJS.Timeout {
    this.stopSweeper();
    this.sweeper = setInterval(() => {
      void this.sweep();
    }, intervalMs);
    this.sweeper.unref();
    return this.sweeper;
  }

  stopSweeper(): void {
    if (!this.sweeper) return;
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /**
   * Make room for a new session. Prefer the oldest idle session; if every
   * remaining session is still within the TTL, evict the least recently used
   * so the process cannot grow without bound.
   */
  private async evictUntilBelowCap(): Promise<void> {
    while (this.sessions.size >= this.maxSessions) {
      const victim = this.oldestSessionId();
      if (!victim) break;
      await this.remove(victim);
    }
  }

  private oldestSessionId(): string | undefined {
    let oldest: SessionEntry<TTransport, TServer> | undefined;
    for (const entry of this.sessions.values()) {
      if (!oldest || entry.lastActivity < oldest.lastActivity) oldest = entry;
    }
    return oldest?.id;
  }
}
