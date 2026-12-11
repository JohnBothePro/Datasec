/**
 * Shared scope for DataSec-Steuer helpers: explicit env, mandant prefix,
 * dates, and row picking. No secrets.
 */
import { canUseEnv } from "../auth.js";
import { session, type DatasecEnvName } from "../client.js";
import { STEER_SHAPE } from "./envelope.js";

export const EIGENBESTAND_MANDANTS = ["600", "605", "27", "900"] as const;

export const INBOX_PAGE_SIZE_DEFAULT = 40;
export const INBOX_PAGE_SIZE_MAX = 100;
export const INBOX_PAGES_DEFAULT = 2;
export const INBOX_PAGES_MAX = 4;
export const INBOX_MAX_MANDANTS = 8;
export const INBOX_MAX_SEARCHES = 16;

export type ExplicitEnv = DatasecEnvName;

export function bindExplicitEnv(
  env: unknown
): { ok: true; env: ExplicitEnv } | { ok: false; error: string } {
  if (env !== "test" && env !== "prod") {
    return {
      ok: false,
      error:
        "env ist Pflicht und muss exakt 'test' oder 'prod' sein. Kein stiller Default auf DATASEC_ENV.",
    };
  }
  if (!canUseEnv(env)) {
    return {
      ok: false,
      error: `Umgebung '${env}' ist für diesen API-Key nicht freigegeben.`,
    };
  }
  session.setEnv(env);
  return { ok: true, env };
}

/** Existing write helpers: omit env → keep session. Pass env → switch explicitly. */
export function bindOptionalEnv(
  env: unknown
): { ok: true; env: ExplicitEnv | null } | { ok: false; error: string } {
  if (env === undefined || env === null || env === "") return { ok: true, env: null };
  return bindExplicitEnv(env);
}

export function steer<T extends Record<string, unknown>>(row: T): T & { shape: typeof STEER_SHAPE } {
  return { shape: STEER_SHAPE, ...row };
}

export function normalizeMandants(input?: string[]): { mandants: string[]; warnings: string[] } {
  const raw = input?.length ? input : [...EIGENBESTAND_MANDANTS];
  const warnings: string[] = [];
  const mandants: string[] = [];
  for (const item of raw) {
    const t = String(item ?? "").trim();
    if (!/^\d{1,8}$/.test(t)) {
      warnings.push(`Mandant '${t}' ignoriert (nur Ziffern für PARTNERID-Präfix).`);
      continue;
    }
    if (!mandants.includes(t)) mandants.push(t);
  }
  if (!mandants.length) {
    warnings.push(
      `Keine gültigen Mandanten — Fallback Eigenbestand ${EIGENBESTAND_MANDANTS.join(", ")}.`
    );
    return { mandants: [...EIGENBESTAND_MANDANTS], warnings };
  }
  if (mandants.length > INBOX_MAX_MANDANTS) {
    warnings.push(`Maximal ${INBOX_MAX_MANDANTS} Mandanten pro Call.`);
    return { mandants: mandants.slice(0, INBOX_MAX_MANDANTS), warnings };
  }
  return { mandants, warnings };
}

export function mandantFromPartner(partnerid: string | undefined, mandants: string[]): string | null {
  if (!partnerid) return null;
  const sorted = [...mandants].sort((a, b) => b.length - a.length);
  for (const m of sorted) {
    if (partnerid === m || partnerid.startsWith(`${m}.`)) return m;
  }
  return null;
}

export function partnerPrefix(mandant: string): string {
  return `${mandant}.`;
}

/** Parse Datasec / ISO / German dates to epoch ms (UTC). */
export function parseDatasecTime(value: string | undefined | null): number | null {
  if (!value) return null;
  const s = value.trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (iso) {
    return Date.UTC(
      Number(iso[1]),
      Number(iso[2]) - 1,
      Number(iso[3]),
      Number(iso[4] ?? 0),
      Number(iso[5] ?? 0),
      Number(iso[6] ?? 0)
    );
  }
  const de = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (de) {
    return Date.UTC(
      Number(de[3]),
      Number(de[2]) - 1,
      Number(de[1]),
      Number(de[4] ?? 0),
      Number(de[5] ?? 0),
      Number(de[6] ?? 0)
    );
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function parseWindowBound(
  value: string | undefined,
  edge: "start" | "end"
): number | null {
  if (!value?.trim()) return null;
  const hasTime = /[ T]\d{2}:\d{2}/.test(value) || /T\d{2}:\d{2}/.test(value);
  const ms = parseDatasecTime(value);
  if (ms == null) return null;
  if (hasTime) return ms;
  if (edge === "end") return ms + 24 * 60 * 60 * 1000 - 1;
  return ms;
}

export function parseCursor(cursor: unknown): Record<string, number> {
  if (!cursor) return {};
  let obj: unknown = cursor;
  if (typeof cursor === "string") {
    try {
      obj = JSON.parse(cursor);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 1) out[String(k)] = Math.floor(n);
  }
  return out;
}

export function fieldOf(row: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const direct = row[key];
    if (direct != null && String(direct).trim()) return String(direct).trim();
    const found = Object.keys(row).find((rk) => rk.toLowerCase() === key.toLowerCase());
    if (found && row[found] != null && String(row[found]).trim()) return String(row[found]).trim();
  }
  return undefined;
}

export function extractRows(json: unknown): Record<string, unknown>[] {
  if (Array.isArray(json)) {
    return json.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x));
  }
  if (!json || typeof json !== "object") return [];
  const o = json as Record<string, unknown>;
  for (const key of ["DATA", "data", "NOTES", "notes", "ROWS", "rows", "ITEMS", "items", "HISTORY", "history"]) {
    const v = o[key];
    if (Array.isArray(v)) {
      return v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x));
    }
  }
  return [];
}

export interface NoteRow {
  at: string | null;
  by: string | null;
  text: string;
}

export function parseNotes(
  json: unknown,
  returnText: string | null,
  max = 20,
  textCap = 500
): NoteRow[] {
  const rows = extractRows(json);
  const notes: NoteRow[] = [];
  for (const row of rows) {
    const text = fieldOf(row, "NOTE", "TEXT", "SNOTE", "MESSAGE", "CONTENT", "NOTIZ", "BEMERKUNG");
    if (!text) continue;
    notes.push({
      at: fieldOf(row, "CREATE_ON", "DATE", "CHANGEDATE", "UPDATE_ON") ?? null,
      by: fieldOf(row, "CREATE_BY", "LOGIN", "USER", "CHANGEDBY", "BEARBEITER") ?? null,
      text: text.slice(0, textCap),
    });
    if (notes.length >= max) break;
  }
  if (!notes.length && returnText?.trim()) {
    const text = returnText.trim().slice(0, textCap);
    if (text && !text.startsWith("<")) {
      notes.push({ at: null, by: null, text });
    }
  }
  return notes;
}

export interface HistEvent {
  at: string | null;
  by: string | null;
  fromState: string | null;
  toState: string | null;
  ticketId: string | null;
  ticketNr: string | null;
}

const HISTORY_ROW_CAP = 2000;

export function parseHistory(json: unknown): { events: HistEvent[]; truncated: boolean } {
  const rows = extractRows(json);
  const truncated = rows.length > HISTORY_ROW_CAP;
  const events: HistEvent[] = [];
  for (const row of rows.slice(0, HISTORY_ROW_CAP)) {
    const toState = fieldOf(row, "NEWSTATE", "TOSTATE", "NEW_STATE", "STATE_NEW", "STATE") ?? null;
    const fromState = fieldOf(row, "OLDSTATE", "FROMSTATE", "OLD_STATE", "STATE_OLD") ?? null;
    events.push({
      at: fieldOf(row, "CHANGEDATE", "CHANGE_ON", "DATE", "CREATE_ON", "UPDATE_ON", "TIMESTAMP") ?? null,
      by: fieldOf(row, "LOGIN", "USER", "CHANGEDBY", "CREATE_BY", "UPDATE_BY", "BEARBEITER") ?? null,
      fromState,
      toState,
      ticketId: fieldOf(row, "TICKETID", "ticketid") ?? null,
      ticketNr: fieldOf(row, "TICKETNR", "ticketnr") ?? null,
    });
  }
  return { events, truncated };
}

export function publicHist(ev: HistEvent): {
  at: string | null;
  by: string | null;
  fromState: string | null;
  toState: string | null;
} {
  return { at: ev.at, by: ev.by, fromState: ev.fromState, toState: ev.toState };
}
