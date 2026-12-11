/**
 * Mitschreiber (nur lesend): fragt Datasec in festem Takt nach geänderten Tickets und schreibt Änderungen von
 * Status, Postkorb und Bearbeiter (update_by) mit Zeitstempel in ein lokales Protokoll auf dem Server.
 * Der Ticket-Export liest dieses Protokoll ein (verifizierte Akteure / Postkorb-Wechsel).
 *
 * Last pro Lauf: 1–n REST-Suchen (UPDATE_ON >= Cursor, je 100 Treffer, max. maxPages) + 1 SOAP getTicketsStatesHist
 * für das Zeitfenster seit dem letzten Lauf. Im Dienst alle 10 min, außerhalb 60 min. Keine Schreibaufrufe gegen Datasec.
 *
 * Steuerung: Datei watch.json neben exports/ (wird bei jedem Lauf neu gelesen → ohne Neustart abschaltbar).
 * Ablage:   <watchDir>/events-YYYY-MM.jsonl, state.json, snapshot.json
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as rest from "./rest.js";
import * as soap from "./soap.js";
import { decodeXml } from "./partner-address.js";
import { repoFile } from "./helpers/envelope.js";
import { toBerlinNaive, ms, type WatchEvent } from "./ticket-derive.js";

export interface WatchConfig {
  enabled: boolean;
  intervalMinutes: number;
  offHoursIntervalMinutes: number;
  serviceHours: { days: number[]; from: string; to: string };
  overlapSeconds: number;
  pageSize: number;
  maxPages: number;
  firstLookbackMinutes: number;
  snapshotRetentionDays: number;
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  enabled: false,
  intervalMinutes: 10,
  offHoursIntervalMinutes: 60,
  serviceHours: { days: [1, 2, 3, 4, 5, 6], from: "06:00", to: "21:00" },
  overlapSeconds: 30,
  pageSize: 100,
  maxPages: 10,
  firstLookbackMinutes: 15,
  snapshotRetentionDays: 120,
};

export function watchDir(): string {
  return process.env.DATASEC_WATCH_DIR?.trim() || join(dirname(repoFile("exports")), "watch");
}
export function watchConfigPath(): string {
  return process.env.DATASEC_WATCH_CONFIG?.trim() || join(dirname(watchDir()), "watch.json");
}

export function readWatchConfig(path = watchConfigPath()): WatchConfig {
  try {
    if (!existsSync(path)) return { ...DEFAULT_WATCH_CONFIG };
    const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Partial<WatchConfig>;
    const c = { ...DEFAULT_WATCH_CONFIG, ...raw, serviceHours: { ...DEFAULT_WATCH_CONFIG.serviceHours, ...(raw.serviceHours ?? {}) } };
    c.intervalMinutes = Math.min(Math.max(Number(c.intervalMinutes) || 10, 5), 120); // nie schneller als 5 min
    c.offHoursIntervalMinutes = Math.min(Math.max(Number(c.offHoursIntervalMinutes) || 60, 10), 360);
    c.pageSize = Math.min(Math.max(Number(c.pageSize) || 100, 10), 200);
    c.maxPages = Math.min(Math.max(Number(c.maxPages) || 10, 1), 20);
    return c;
  } catch {
    return { ...DEFAULT_WATCH_CONFIG, enabled: false };
  }
}

// ───────────────────────── Typen ─────────────────────────

interface TicketRow {
  ticketid: string;
  ticketnr: string;
  state: string;
  postkorb: string;
  update_by: string;
  update_on: string;
  create_on: string;
  create_by: string;
}
interface SnapEntry {
  nr: string;
  st: string;
  pk: string;
  by: string;
  on: string;
  seen: string;
}
export interface WatchState {
  startedAt: string | null;
  cursor: string | null;
  histCursor: string | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  lastDurationMs: number | null;
  lastChangedTickets: number;
  lastRequests: number;
  polls: number;
  failedPolls: number;
  consecutiveErrors: number;
  events: number;
  lastError: string | null;
  recentKeys: string[];
  lastPrune: string | null;
}
export interface WatchDeps {
  search(opts: { from: string; start: number; max: number }): Promise<{ ok: boolean; tickets: Array<Record<string, string | undefined>>; total: number | null; error?: string }>;
  stateHist(from: string, to: string): Promise<{ ok: boolean; json: unknown | null; errorText?: string }>;
  now(): Date;
  dir: string;
}

const dec = (v: unknown) => (v === undefined || v === null ? "" : decodeXml(String(v)).replace(/\u00a0/g, " ").trim());
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

function defaultDeps(): WatchDeps {
  return {
    search: async ({ from, start, max }) => {
      const r = await rest.searchTickets({
        start,
        max,
        sort: "update_on",
        dir: "asc",
        filters: [{ field: "UPDATE_ON", op: ">=", val: from }],
        timeoutMs: 25_000,
      });
      return { ok: r.ok, tickets: r.tickets as Array<Record<string, string | undefined>>, total: r.total, error: r.error };
    },
    stateHist: (from, to) => soap.getTicketsStatesHist(from, to, { timeoutMs: 60_000 }) as Promise<{ ok: boolean; json: unknown | null; errorText?: string }>,
    now: () => new Date(),
    dir: watchDir(),
  };
}

// ───────────────────────── Datei-Helfer ─────────────────────────

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}
function writeJsonAtomic(file: string, v: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(v), "utf8");
  renameSync(`${file}.tmp`, file);
}
const EMPTY_STATE: WatchState = {
  startedAt: null,
  cursor: null,
  histCursor: null,
  lastPollAt: null,
  lastOkAt: null,
  lastDurationMs: null,
  lastChangedTickets: 0,
  lastRequests: 0,
  polls: 0,
  failedPolls: 0,
  consecutiveErrors: 0,
  events: 0,
  lastError: null,
  recentKeys: [],
  lastPrune: null,
};
export function readWatchState(dir = watchDir()): WatchState {
  return { ...EMPTY_STATE, ...readJson<Partial<WatchState>>(join(dir, "state.json"), {}) };
}

/** Rechnen auf "naiven" lokalen Zeitstrings (ohne Zeitzonen-Umrechnung). */
const addSec = (t: string, sec: number) => new Date(ms(t) + sec * 1000).toISOString().slice(0, 19).replace("T", " ");

// ───────────────────────── Ein Lauf ─────────────────────────

function toRow(t: Record<string, string | undefined>): TicketRow {
  return {
    ticketid: dec(t.ticketid),
    ticketnr: dec(t.ticketnr),
    state: dec(t.state),
    postkorb: norm(dec(t.postkorb)),
    update_by: dec(t.update_by),
    update_on: dec(t.update_on).replace(/\.0$/, ""),
    create_on: dec(t.create_on).replace(/\.0$/, ""),
    create_by: dec(t.create_by),
  };
}

export interface PollResult {
  ok: boolean;
  skipped?: string;
  changedTickets: number;
  newEvents: number;
  requests: number;
  durationMs: number;
  warnings: string[];
  error?: string;
}

export async function pollOnce(opts: { deps?: Partial<WatchDeps>; config?: WatchConfig; force?: boolean } = {}): Promise<PollResult> {
  const deps = { ...defaultDeps(), ...(opts.deps ?? {}) } as WatchDeps;
  const cfg = opts.config ?? readWatchConfig();
  const t0 = Date.now();
  const warnings: string[] = [];
  if (!cfg.enabled && !opts.force) return { ok: true, skipped: "disabled", changedTickets: 0, newEvents: 0, requests: 0, durationMs: 0, warnings };
  const dir = deps.dir;
  mkdirSync(dir, { recursive: true });
  const stateFile = join(dir, "state.json");
  const snapFile = join(dir, "snapshot.json");
  const state = readWatchState(dir);
  const snap = readJson<Record<string, SnapEntry>>(snapFile, {});
  const nowD = deps.now();
  const now = toBerlinNaive(nowD);
  state.lastPollAt = now;
  state.polls++;
  let requests = 0;
  let newEvents = 0;
  const events: WatchEvent[] = [];
  try {
    if (!state.cursor) {
      state.startedAt = now;
      state.cursor = addSec(now, -cfg.firstLookbackMinutes * 60);
      state.histCursor = state.cursor;
    }
    // 1) geänderte Tickets seit Cursor (aufsteigend nach update_on)
    const from = addSec(state.cursor, -cfg.overlapSeconds);
    const rows: TicketRow[] = [];
    for (let page = 0; page < cfg.maxPages; page++) {
      const r = await deps.search({ from, start: 1 + page * cfg.pageSize, max: cfg.pageSize });
      requests++;
      if (!r.ok) throw new Error(`Ticketsuche: ${r.error ?? "Fehler"}`);
      rows.push(...r.tickets.map(toRow).filter((x) => x.ticketid));
      if (r.tickets.length < cfg.pageSize || (r.total !== null && 1 + (page + 1) * cfg.pageSize > r.total)) break;
      if (page === cfg.maxPages - 1) warnings.push(`Mehr als ${cfg.maxPages * cfg.pageSize} geänderte Tickets seit ${from}; Rest im nächsten Lauf.`);
    }
    rows.sort((a, b) => a.update_on.localeCompare(b.update_on));
    const byId = new Map<string, TicketRow>();
    for (const r of rows) byId.set(r.ticketid, r);

    let maxOn = state.cursor;
    for (const r of byId.values()) {
      const prev = snap[r.ticketid];
      if (!prev) {
        events.push({ type: "seen", t: now, ticketid: r.ticketid, ticketnr: r.ticketnr, update_on: r.update_on, update_by: r.update_by, state: r.state, postkorb: r.postkorb });
      } else if (r.update_on >= prev.on || r.state !== prev.st || r.postkorb !== prev.pk || r.update_by !== prev.by) {
        const win: [string | null, string] = [prev.seen, r.update_on || now];
        if (r.postkorb !== prev.pk) events.push({ type: "change", t: now, ticketid: r.ticketid, ticketnr: r.ticketnr, field: "postkorb", from: prev.pk, to: r.postkorb, window: win, update_on: r.update_on, update_by: r.update_by });
        if (r.state !== prev.st) events.push({ type: "change", t: now, ticketid: r.ticketid, ticketnr: r.ticketnr, field: "state", from: prev.st, to: r.state, window: win, update_on: r.update_on, update_by: r.update_by });
        if (r.update_by !== prev.by && r.update_on > prev.on) events.push({ type: "change", t: now, ticketid: r.ticketid, ticketnr: r.ticketnr, field: "bearbeiter", from: prev.by, to: r.update_by, window: win, update_on: r.update_on, update_by: r.update_by });
      }
      snap[r.ticketid] = { nr: r.ticketnr, st: r.state, pk: r.postkorb, by: r.update_by, on: r.update_on, seen: now };
      if (r.update_on > maxOn) maxOn = r.update_on;
    }

    // 2) Statuszeilen seit letztem Lauf → Akteur nur, wenn update_by zeitlich passt (≤ 10 s)
    const histFrom = addSec(state.histCursor ?? state.cursor, -60);
    const maxSpanMs = 6 * 86_400_000;
    const hFrom = ms(now) - ms(histFrom) > maxSpanMs ? addSec(now, -maxSpanMs / 1000) : histFrom;
    if (hFrom !== histFrom) warnings.push("Statushistorie-Fenster auf 6 Tage begrenzt (Datasec-Limit 7 Tage).");
    const h = await deps.stateHist(hFrom, now);
    requests++;
    const j = h.json as { SUCCESS?: boolean; DATA?: { ROWS?: Array<Record<string, unknown>>; ROWCOUNT?: unknown } } | null;
    if (!h.ok || (j && j.SUCCESS === false)) {
      warnings.push(`Statushistorie: ${dec(h.errorText || (j as { ERRORTEXT?: string } | null)?.ERRORTEXT) || "Fehler"}`);
    } else {
      const hrows = (j?.DATA?.ROWS ?? []).map((x) => ({
        ticketid: dec(x.TICKETID),
        action: dec(x.ACTION),
        state: dec(x.STATE),
        stateText: dec(x.STATE_TEXT),
        start: dec(x.STATE_START).replace(/\.0$/, ""),
        end: dec(x.STATE_END).replace(/\.0$/, "") || null,
      }));
      if (hrows.length >= 10_000) warnings.push("Statushistorie am 10.000-Zeilen-Deckel; Akteure evtl. unvollständig.");
      const keys = new Set(state.recentKeys);
      const perTicket = new Map<string, typeof hrows>();
      for (const x of hrows) {
        if (!byId.has(x.ticketid)) continue;
        const arr = perTicket.get(x.ticketid) ?? [];
        arr.push(x);
        perTicket.set(x.ticketid, arr);
      }
      for (const [tid, arr] of perTicket) {
        const tr = byId.get(tid)!;
        const latest = arr.reduce((a, b) => (b.start > a.start ? b : a));
        if (!tr.update_by || !tr.update_on || Math.abs(ms(latest.start) - ms(tr.update_on)) > 10_000) continue;
        for (const x of arr.filter((y) => y.start === latest.start)) {
          const key = `${tid}|${x.start}|${x.state}`;
          if (keys.has(key)) continue;
          keys.add(key);
          events.push({
            type: "state",
            t: now,
            ticketid: tid,
            ticketnr: tr.ticketnr,
            state: x.state,
            stateText: x.stateText,
            action: x.action,
            start: x.start,
            end: x.end,
            actor: tr.update_by,
            actorBasis: `Mitschreiber: Ticket-Feld update_by=${tr.update_by} (update_on ${tr.update_on}, Δ ${Math.round(Math.abs(ms(latest.start) - ms(tr.update_on)) / 1000)} s zur Statuszeile)`,
            update_on: tr.update_on,
            update_by: tr.update_by,
          });
        }
      }
      const cutoff = ms(now) - 2 * 3600_000;
      state.recentKeys = [...keys].filter((k) => ms(k.split("|")[1]) >= cutoff).slice(-2000);
      state.histCursor = now;
    }

    // 3) schreiben
    if (events.length) {
      const month = now.slice(0, 7);
      appendFileSync(join(dir, `events-${month}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      newEvents = events.length;
      state.events += newEvents;
    }
    // Cursor nur vorwärts; bei Fehler der Statushistorie bleibt histCursor stehen (nächster Lauf holt nach)
    state.cursor = maxOn;
    const dayNow = now.slice(0, 10);
    if (state.lastPrune !== dayNow) {
      const cutoff = addSec(now, -cfg.snapshotRetentionDays * 86_400);
      for (const [k, v] of Object.entries(snap)) if (v.seen < cutoff) delete snap[k];
      state.lastPrune = dayNow;
    }
    writeJsonAtomic(snapFile, snap);
    state.lastOkAt = now;
    state.consecutiveErrors = 0;
    state.lastError = null;
    state.lastChangedTickets = byId.size;
    state.lastRequests = requests;
    state.lastDurationMs = Date.now() - t0;
    writeJsonAtomic(stateFile, state);
    return { ok: true, changedTickets: byId.size, newEvents, requests, durationMs: state.lastDurationMs, warnings };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    state.failedPolls++;
    state.consecutiveErrors++;
    state.lastError = `${now}: ${msg}`.slice(0, 400);
    state.lastRequests = requests;
    state.lastDurationMs = Date.now() - t0;
    writeJsonAtomic(stateFile, state);
    return { ok: false, changedTickets: 0, newEvents, requests, durationMs: state.lastDurationMs, warnings, error: msg };
  }
}

// ───────────────────────── Taktung ─────────────────────────

export function inServiceHours(cfg: WatchConfig, d: Date): boolean {
  const local = toBerlinNaive(d); // YYYY-MM-DD HH:MM:SS
  const dow = ((new Date(`${local.slice(0, 10)}T12:00:00Z`).getUTCDay() + 6) % 7) + 1; // 1=Mo
  const hm = local.slice(11, 16);
  return cfg.serviceHours.days.includes(dow) && hm >= cfg.serviceHours.from && hm < cfg.serviceHours.to;
}

export function nextDelayMs(cfg: WatchConfig, d: Date, consecutiveErrors: number): number {
  const base = (inServiceHours(cfg, d) ? cfg.intervalMinutes : cfg.offHoursIntervalMinutes) * 60_000;
  const backoff = consecutiveErrors >= 3 ? Math.min(2 ** (consecutiveErrors - 2), 6) : 1;
  return Math.min(base * backoff, 60 * 60_000) + Math.floor(Math.random() * 15_000);
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startWatcher(log: (m: string) => void = (m) => console.error(m)): void {
  if (timer) return;
  const loop = async (first: boolean) => {
    let delay = 5 * 60_000;
    try {
      const cfg = readWatchConfig();
      if (cfg.enabled && !running) {
        running = true;
        try {
          const r = await pollOnce({ config: cfg });
          if (!r.ok) log(`[datasec-watch] Lauf fehlgeschlagen: ${r.error}`);
          else if (r.newEvents || first) log(`[datasec-watch] ok changed=${r.changedTickets} events=${r.newEvents} requests=${r.requests} ${r.durationMs}ms`);
        } finally {
          running = false;
        }
      }
      if (cfg.enabled) delay = nextDelayMs(cfg, new Date(), readWatchState().consecutiveErrors);
    } catch (e) {
      // darf den Dienst nie beeinträchtigen
      log(`[datasec-watch] interner Fehler: ${e instanceof Error ? e.message : String(e)}`);
    }
    timer = setTimeout(() => void loop(false), delay);
    timer.unref?.();
  };
  timer = setTimeout(() => void loop(true), 30_000);
  timer.unref?.();
  log(`[datasec-watch] Mitschreiber bereit (Konfig ${watchConfigPath()}, enabled=${readWatchConfig().enabled})`);
}
export function stopWatcher(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

// ───────────────────────── Lesen (Export, Tools) ─────────────────────────

export function readWatchEvents(opts: { ticketid?: string; ticketnr?: string; sinceDay?: string; dir?: string; limit?: number } = {}): { events: WatchEvent[]; startedAt: string | null } {
  const dir = opts.dir ?? watchDir();
  const st = readWatchState(dir);
  if (!existsSync(dir)) return { events: [], startedAt: st.startedAt };
  const files = readdirSync(dir)
    .filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f))
    .filter((f) => !opts.sinceDay || f.slice(7, 14) >= opts.sinceDay.slice(0, 7))
    .sort();
  const out: WatchEvent[] = [];
  for (const f of files) {
    const p = join(dir, f);
    if (statSync(p).size > 200_000_000) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as WatchEvent;
        if (opts.ticketid && e.ticketid !== opts.ticketid) continue;
        if (opts.ticketnr && !opts.ticketid && e.ticketnr !== opts.ticketnr) continue;
        if (opts.sinceDay && e.t < opts.sinceDay) continue;
        out.push(e);
      } catch {
        /* defekte Zeile überspringen */
      }
    }
  }
  const limited = opts.limit ? out.slice(-opts.limit) : out;
  return { events: limited, startedAt: st.startedAt };
}

export function watchStatus(dir = watchDir()): Record<string, unknown> {
  const cfg = readWatchConfig();
  const st = readWatchState(dir);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^events-.*\.jsonl$/.test(f)) : [];
  const snapN = Object.keys(readJson<Record<string, unknown>>(join(dir, "snapshot.json"), {})).length;
  return {
    config: cfg,
    configFile: watchConfigPath(),
    configFileExists: existsSync(watchConfigPath()),
    dir,
    state: { ...st, recentKeys: undefined, recentKeyCount: st.recentKeys.length },
    snapshotTickets: snapN,
    eventFiles: files.map((f) => ({ file: f, bytes: statSync(join(dir, f)).size })),
    inServiceHoursNow: inServiceHours(cfg, new Date()),
    nextIntervalMinutes: inServiceHours(cfg, new Date()) ? cfg.intervalMinutes : cfg.offHoursIntervalMinutes,
    readOnly: true,
  };
}
