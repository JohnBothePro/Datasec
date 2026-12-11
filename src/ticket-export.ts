/**
 * Ticket-Export für Training/Lernen: kompletter Verlauf eines Tickets vom Eingang bis zum Abschluss.
 * NUR LESEND gegen Datasec. Schreibt ausschließlich lokale Dateien (Export-Ordner).
 *
 * Quellen (alle read-only):
 *  - REST ticket/{id}                       Ticket-Kern (Kanal, Postkorb, Prozess, Schritt, Wiedervorlage, Partner)
 *  - SOAP getTicketNotes                    Bearbeiter-Notizen/Kommentare (Datum, Verfasser, Postkorb, voller Text)
 *  - SOAP getNewTicketChatNotes             Chat-/App-Nachrichten zum Ticket (falls vorhanden)
 *  - SOAP getTicketsStatesHist (≤7 Tage, wir: Tagesfenster + Disk-Cache) Status-/Aktionsverlauf
 *  - SOAP getLinkedTickets                  Verknüpfungen
 *  - SOAP getTicketProcessFields            Prozessfelder (inkl. Kommentar-/Bemerkungsfelder)
 *  - REST indexes TICKETANLAGEN/TICKETARCHIV + documents (COLLECTID) Mails rein/raus + Anlagen (Original + Text)
 *  - REST indexes ATTACHMENTS (ORIG_COLLECTID)  Dateianhänge der Mails
 *  - Partner-Profil (partner-address.ts)    Mandant, WE, Adresse/Mieter soweit verfügbar
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { docFileName, extOf, isSignatureImage, mailAttachmentFileName } from "./archive/names.js";
import { quickXorBase64 } from "./archive/quickxor.js";
import type { DownloadResult } from "./archive/download.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as rest from "./rest.js";
import * as soap from "./soap.js";
import * as documents from "./documents.js";
import { extractPdfText, isPdfBytes } from "./helpers/pdf-text.js";
import { decodeXml, getPartnerProfile, parseDocumentIndexXml, type PartnerProfile } from "./partner-address.js";
import { repoFile } from "./helpers/envelope.js";
import {
  attributeStates,
  buildPostkorbHistory,
  classifyMailDirection,
  parseHeaderDateLocal,
  tally,
  type DocLite,
  type HistLite,
  type NoteLite,
  type PostkorbHistory,
  type Provenance,
  type StateAttribution,
  type WatchEvent,
} from "./ticket-derive.js";
import { readWatchEvents } from "./ticket-watch.js";

export const EXPORT_VERSION = 2;
const HIST_ROW_CAP = 10000;

// ───────────────────────── Typen ─────────────────────────

export interface SoapLike {
  ok: boolean;
  json: unknown | null;
  errorText?: string;
  success?: boolean;
  returnText?: string | null;
}
export interface DocFetch {
  ok: boolean;
  bytes: Buffer | null;
  contentType: string | null;
  text?: string;
  error?: string;
}
export interface ExportDeps {
  ticketByNr(ticketnr: string): Promise<{ ok: boolean; ticket: Record<string, string | undefined> | null; error?: string }>;
  ticketDetail(ticketid: string): Promise<{ ok: boolean; ticket: Record<string, string | undefined> | null; error?: string }>;
  notes(ticketnr: string): Promise<SoapLike>;
  chat(from: string, to: string, ticketnr: string): Promise<SoapLike>;
  stateHist(from: string, to: string): Promise<SoapLike>;
  links(ticketid: string): Promise<SoapLike>;
  processFields(ticketnr: string): Promise<SoapLike>;
  searchDocs(o: { documentType: string; field: string; value: string; start: number; max: number }): Promise<{ ok: boolean; httpStatus: number; text: string; error?: string }>;
  fetchDoc(o: { documentType: string; collectid: string }): Promise<DocFetch>;
  /** Gestreamter Abruf direkt in eine Datei (bevorzugt; ohne Komplettpuffer im RAM). */
  downloadDoc?(o: { documentType: string; collectid: string; destPath: string }): Promise<DownloadResult>;
  pdfText(buf: Buffer): Promise<{ text: string; note: string }>;
  profile(partnerid: string, ticketid?: string): Promise<PartnerProfile | null>;
  now(): Date;
  histCacheDir: string | null;
  /** Mitschreiber-Protokoll (lokal) für dieses Ticket. */
  watchEvents(ticketid: string, ticketnr: string): { events: WatchEvent[]; startedAt: string | null };
}

export interface TimelineEvent {
  at: string; // "YYYY-MM-DD HH:MM:SS"
  kind:
    | "created"
    | "note"
    | "chat"
    | "mail_in"
    | "mail_out"
    | "document"
    | "state"
    | "forward"
    | "reminder"
    | "process"
    | "link"
    | "reopen"
    | "closed"
    | "postkorb"
    | "watch";
  actor?: string | null;
  postkorb?: string | null;
  title: string;
  text?: string;
  ref?: string;
  /** Herkunft des Akteurs/Werts: "✔ verifiziert" | "≈ abgeleitet (hoch|mittel|niedrig)" */
  mark?: string;
  /** Begründung zur Herkunft (kursiv unter der Überschrift). */
  detail?: string;
}

export interface ExportedAttachment {
  documentType: string;
  collectid: string;
  betreff: string;
  createBy: string;
  createOn: string;
  at: string;
  kanal: string;
  direction: "in" | "out" | "unknown";
  directionBasis: string;
  directionStatus?: string;
  directionConfidence?: string;
  directionEvidence?: string[];
  sentAt?: string | null;
  updateBy?: string;
  barcode?: string;
  ticketLogin?: string | null;
  ablegen?: string;
  kategorie?: string;
  headers: { from?: string; to?: string; cc?: string; date?: string; subject?: string };
  file: string | null;
  /** geplanter Dateiname des Originals (auch wenn includeFiles=false), z. B. für spätere Welle 2 */
  plannedFile?: string;
  textFile: string | null;
  bytes: number;
  sha256?: string;
  quickXor?: string;
  textChars: number;
  extractNote: string;
  containsBankData: boolean;
  mailAttachments: Array<{ collectid: string; filename: string; file: string | null; plannedFile?: string; textFile: string | null; bytes: number; sha256?: string; quickXor?: string; skipped?: string; containsBankData: boolean; error?: string }>;
  error?: string;
}

export interface TicketExport {
  exportVersion: number;
  exportedAt: string;
  env: string;
  ticketnr: string;
  ticketid: string;
  ticket: Record<string, string | undefined>;
  context: Record<string, unknown>;
  comments: Array<{ type: string; at: string; author: string | null; login: string | null; postkorb: string | null; category: string | null; text: string; id: string | null; source: string; origin?: string | null; own?: boolean; initials?: string | null }>;
  stateHistory: Array<{
    at: string;
    end: string | null;
    state: string;
    stateText: string;
    action: string;
    actor: string | null;
    actorLogin: string | null;
    actorStatus: string;
    actorConfidence: string | null;
    actorBasis: string;
    endedBy: { actor: string | null; login: string | null; basis: string } | null;
  }>;
  postkorbHistory: PostkorbHistory;
  watch: { eventsForTicket: number; coverageSince: string | null; used: boolean };
  datenherkunft: Record<string, unknown>;
  links: Array<{ ticketid: string; ticketnr?: string | null; subject?: string | null; created?: string | null; state?: string | null; notes?: number }>;
  processFields: unknown;
  chat: unknown;
  attachments: ExportedAttachment[];
  timeline: TimelineEvent[];
  summary: Record<string, unknown>;
  containsBankData: boolean;
  gaps: string[];
  warnings: string[];
  timings: Record<string, number>;
  callStats?: Record<string, { n: number; ms: number; max: number; bytes: number }>;
}

export interface ExportTicketOptions {
  ticketnr?: string;
  ticketid?: string;
  outDir?: string; // Basisordner; Ticket landet in outDir/<ticketnr>
  includeFiles?: boolean; // Originaldateien speichern (Default true)
  maxDocs?: number; // Default: keine Grenze
  /** "separate" = je Dokument eine .txt in anlagen/; "combined" = alle Textauszüge in texte.md (geschwärzt) */
  textMode?: "separate" | "combined";
  /** Kleine Signaturbilder/Logos aus Mails weglassen */
  skipSignatureImages?: boolean;
  /** Textauszug nur bis zu dieser PDF-Größe (Default 100 MB) */
  pdfTextMaxBytes?: number;
  maxHistoryDays?: number; // Default 120
  deps?: Partial<ExportDeps>;
}

// ───────────────────────── Helfer ─────────────────────────

export function dec(v: unknown): string {
  if (v === undefined || v === null) return "";
  return decodeXml(String(v)).replace(/\u00a0/g, " ").trim();
}

const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g;
const KONTO_RE = /\b(IBAN|Kontonummer|Konto-Nr\.?|Kontonr\.?|BIC|BLZ)\s*[:.]?\s*[A-Z0-9][A-Z0-9 ]{6,33}/gi;

export function hasBankData(s: string): boolean {
  if (!s) return false;
  IBAN_RE.lastIndex = 0;
  KONTO_RE.lastIndex = 0;
  return IBAN_RE.test(s) || KONTO_RE.test(s);
}
export function redactBank(s: string): string {
  if (!s) return s;
  return s.replace(KONTO_RE, (_m, label: string) => `${label}: [Bankdaten entfernt]`).replace(IBAN_RE, "[IBAN entfernt]");
}

/** "03.12.2026 11:18:08" | "2026-11-23 12:44:00.0" | "2026-11-19" → "YYYY-MM-DD HH:MM:SS" */
export function normTime(raw: unknown): string {
  const s = dec(raw);
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}`;
  return s;
}
/** COLLECTID "202612041439330032APIJOHN952" → Zeitstempel */
export function timeFromCollectid(cid: string): string | null {
  const m = cid.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : null;
}
function fmtDe(at: string): string {
  const m = at.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}` : at;
}
function dayList(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  const d = new Date(`${fromDay}T00:00:00Z`);
  const end = new Date(`${toDay}T00:00:00Z`);
  while (d <= end && out.length < 3660) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
function safeName(s: string, max = 60): string {
  return s.replace(/[\\/:*?"<>|\r\n\t]+/g, "_").replace(/\s+/g, " ").trim().slice(0, max).replace(/[\s.]+$/, "") || "dokument";
}
function startsWithPdf(abs: string): boolean {
  try {
    const fd = openSync(abs, "r");
    const b = Buffer.alloc(5);
    readSync(fd, b, 0, 5, 0);
    closeSync(fd);
    return b.toString("latin1") === "%PDF-";
  } catch {
    return false;
  }
}
function rowsOf(json: unknown): Array<Record<string, unknown>> {
  if (!json || typeof json !== "object") return [];
  const o = json as Record<string, unknown>;
  const d = (o.DATA ?? o.data) as Record<string, unknown> | unknown[] | undefined;
  if (Array.isArray(d)) return d as Array<Record<string, unknown>>;
  if (d && typeof d === "object" && Array.isArray((d as Record<string, unknown>).ROWS)) {
    return (d as Record<string, unknown>).ROWS as Array<Record<string, unknown>>;
  }
  return [];
}
function rowCount(json: unknown): number {
  if (!json || typeof json !== "object") return 0;
  const d = ((json as Record<string, unknown>).DATA ?? {}) as Record<string, unknown>;
  const n = Number(d.ROWCOUNT);
  return Number.isFinite(n) ? n : rowsOf(json).length;
}
function errOf(r: SoapLike): string {
  const j = r.json as Record<string, unknown> | null;
  return dec(r.errorText || (j && (j.ERRORTEXT as string)) || (r.ok ? "" : "Aufruf fehlgeschlagen"));
}
function soapOk(r: SoapLike): boolean {
  if (!r.ok) return false;
  const j = r.json as Record<string, unknown> | null;
  if (j && j.SUCCESS === false) return false;
  return true;
}

/** Mail-Kopf aus dem PDF-Text (Von/An/Betreff/Datum). */
export function parseMailHeaders(text: string): ExportedAttachment["headers"] {
  const h: ExportedAttachment["headers"] = {};
  const lines = text.split(/\r?\n/).slice(0, 60);
  for (const raw of lines) {
    const l = raw.trim();
    let m: RegExpMatchArray | null;
    if (!h.from && (m = l.match(/^(?:Von|From|Absender)\s*:\s*(.+)$/i))) h.from = m[1].trim();
    else if (!h.to && (m = l.match(/^(?:An|To|Empfänger)\s*:\s*(.+)$/i))) h.to = m[1].trim();
    else if (!h.cc && (m = l.match(/^(?:Cc|Kopie)\s*:\s*(.+)$/i))) h.cc = m[1].trim();
    else if (!h.subject && (m = l.match(/^(?:Betreff|Subject)\s*:\s*(.+)$/i))) h.subject = m[1].trim();
    else if (!h.date && (m = l.match(/^(?:Datum|Date|Gesendet|Sent)\s*:\s*(.+)$/i))) h.date = m[1].trim();
  }
  return h;
}

const OWN_MAIL_DOMAINS = new RegExp(`@(${(process.env.DATASEC_OWN_MAIL_DOMAINS ?? "prohausplus.de,grundundgruen.de,grund-und-gruen.de").split(",").map((d) => d.trim().replace(/\./g, "\\.")).filter(Boolean).join("|")})`, "i");
export function classifyDirection(row: Record<string, string>, headers: ExportedAttachment["headers"]): { direction: "in" | "out" | "unknown"; basis: string } {
  const r = classifyMailDirection(row, headers, OWN_MAIL_DOMAINS);
  return { direction: r.direction, basis: r.basis };
}

function mailBody(text: string, max = 4000): string {
  const t = text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{3,}/g, "  ").trim();
  return t.length > max ? `${t.slice(0, max)}\n… [gekürzt, Volltext in Anlage]` : t;
}

// ───────────────────────── Default-Deps ─────────────────────────

function defaultDeps(): ExportDeps {
  return {
    ticketByNr: async (nr) => {
      const r = await rest.getTicketByNr(nr, { timeoutMs: 30_000 });
      return { ok: r.ok, ticket: r.ticket as Record<string, string | undefined> | null, error: r.error };
    },
    ticketDetail: async (id) => {
      const r = await rest.getTicketDetail(id, { timeoutMs: 30_000 });
      return { ok: r.ok, ticket: r.ticket as Record<string, string | undefined> | null, error: r.error };
    },
    notes: (nr) => soap.getTicketNotes(nr, "", { timeoutMs: 30_000 }),
    chat: (from, to, nr) => soap.getNewTicketChatNotes(from, to, nr),
    stateHist: (from, to) => soap.getTicketsStatesHist(from, to, { timeoutMs: 120_000 }),
    links: (id) => soap.getLinkedTickets(id, { timeoutMs: 30_000 }),
    processFields: (nr) => soap.getTicketProcessFields(nr),
    searchDocs: async (o) => {
      const r = await documents.searchByDocumentType({
        documentType: o.documentType,
        start: o.start,
        max: o.max,
        filters: [{ field: o.field, op: "=", val: o.value }],
        timeoutMs: 60_000,
      });
      return { ok: r.ok, httpStatus: r.httpStatus, text: r.text, error: r.error };
    },
    fetchDoc: async (o) => {
      const r = await documents.getDocument({
        documentType: o.documentType,
        indexField: "COLLECTID",
        indexValue: o.collectid,
        format: "binary",
        timeoutMs: 120_000,
      });
      if (!r.ok) return { ok: false, bytes: null, contentType: r.contentType, error: r.error ?? `HTTP ${r.httpStatus}` };
      if (r.base64) return { ok: true, bytes: Buffer.from(r.base64, "base64"), contentType: r.contentType };
      return { ok: true, bytes: Buffer.from(r.text ?? "", "utf8"), contentType: r.contentType, text: r.text };
    },
    downloadDoc: (o) => documents.downloadDocumentToFile({ documentType: o.documentType, indexField: "COLLECTID", indexValue: o.collectid, destPath: o.destPath, idleTimeoutMs: 90_000, maxMs: 300_000 }),
    pdfText: async (buf) => {
      const r = await extractPdfText(buf, 400_000, { timeoutMs: 60_000 });
      return { text: r.text, note: r.extractNote };
    },
    profile: async (pid, tid) => {
      try {
        return await getPartnerProfile(pid, { ticketid: tid, timeoutMs: 15_000 });
      } catch {
        return null;
      }
    },
    now: () => new Date(),
    histCacheDir: process.env.DATASEC_STATE_HIST_CACHE?.trim() || repoFile("data/state-hist"),
    watchEvents: (id, nr) => readWatchEvents({ ticketid: id, ticketnr: nr }),
  };
}

export function defaultExportDir(): string {
  return process.env.DATASEC_EXPORT_DIR?.trim() || repoFile("exports");
}

// ───────────────────────── Status-Historie (Tagesfenster + Cache) ─────────────────────────

type HistRow = { TICKETID: string; ACTION: string; STATE: string; STATE_TEXT: string; STATE_START: string; STATE_END: string };

function compactHist(rows: Array<Record<string, unknown>>): HistRow[] {
  return rows.map((r) => ({
    TICKETID: dec(r.TICKETID),
    ACTION: dec(r.ACTION),
    STATE: dec(r.STATE),
    STATE_TEXT: dec(r.STATE_TEXT),
    STATE_START: dec(r.STATE_START).replace(/\.0$/, ""),
    STATE_END: dec(r.STATE_END).replace(/\.0$/, ""),
  }));
}

async function histWindow(deps: ExportDeps, from: string, to: string, depth: number, warnings: string[]): Promise<HistRow[] | null> {
  const r = await deps.stateHist(from, to);
  if (!soapOk(r)) {
    warnings.push(`Statushistorie ${from}–${to}: ${errOf(r) || "Fehler"}`);
    return null;
  }
  const n = rowCount(r.json);
  const rows = rowsOf(r.json);
  if ((n >= HIST_ROW_CAP || rows.length >= HIST_ROW_CAP) && depth < 3) {
    // Fenster halbieren/vierteln, bis unter dem Datasec-Deckel
    const a = new Date(from.replace(" ", "T") + "Z").getTime();
    const b = new Date(to.replace(" ", "T") + "Z").getTime();
    const parts = depth === 0 ? 4 : 6;
    const step = Math.ceil((b - a + 1000) / parts);
    const out: HistRow[] = [];
    for (let i = 0; i < parts; i++) {
      const s = new Date(a + i * step);
      const e = new Date(Math.min(b, a + (i + 1) * step - 1000));
      const sub = await histWindow(deps, s.toISOString().slice(0, 19).replace("T", " "), e.toISOString().slice(0, 19).replace("T", " "), depth + 1, warnings);
      if (!sub) return null;
      out.push(...sub);
    }
    return out;
  }
  if (n >= HIST_ROW_CAP) warnings.push(`Statushistorie ${from}–${to}: Datasec-Deckel ${HIST_ROW_CAP} Zeilen erreicht, evtl. unvollständig.`);
  return compactHist(rows);
}

async function histDay(deps: ExportDeps, day: string, today: string, warnings: string[], stats: { cached: number; fetched: number }): Promise<HistRow[] | null> {
  const dir = deps.histCacheDir;
  const file = dir ? join(dir, `${day}.json`) : null;
  if (file && day < today && existsSync(file)) {
    try {
      const c = JSON.parse(readFileSync(file, "utf8")) as { complete?: boolean; rows?: HistRow[] };
      if (c.complete && Array.isArray(c.rows)) {
        stats.cached++;
        return c.rows;
      }
    } catch {
      /* neu laden */
    }
  }
  const before = warnings.length;
  const rows = await histWindow(deps, `${day} 00:00:00`, `${day} 23:59:59`, 0, warnings);
  stats.fetched++;
  if (rows && file && day < today && warnings.length === before) {
    try {
      mkdirSync(dir!, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify({ day, complete: true, rows }), "utf8");
      renameSync(`${file}.tmp`, file);
    } catch {
      /* Cache optional */
    }
  }
  return rows;
}

async function stateHistoryFor(
  deps: ExportDeps,
  ticketid: string,
  fromDay: string,
  toDay: string,
  maxDays: number,
  warnings: string[],
  gaps: string[]
): Promise<{ rows: HistRow[]; stats: { cached: number; fetched: number; days: number } }> {
  const today = deps.now().toISOString().slice(0, 10);
  let days = dayList(fromDay, toDay);
  if (days.length > maxDays) {
    const head = Math.ceil(maxDays / 2);
    const tail = maxDays - head;
    gaps.push(`Statushistorie: Ticket lief ${days.length} Tage; geladen nur die ersten ${head} und letzten ${tail} Tage (maxHistoryDays=${maxDays}).`);
    days = [...days.slice(0, head), ...days.slice(days.length - tail)];
  }
  const stats = { cached: 0, fetched: 0, days: days.length };
  const out: HistRow[] = [];
  const queue = [...days];
  const workers = Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const day = queue.shift()!;
      const rows = await histDay(deps, day, today, warnings, stats);
      if (rows) out.push(...rows.filter((r) => r.TICKETID === ticketid));
    }
  });
  await Promise.all(workers);
  out.sort((a, b) => a.STATE_START.localeCompare(b.STATE_START));
  // Duplikate (überlappende Fenster) entfernen
  const seen = new Set<string>();
  return {
    rows: out.filter((r) => {
      const k = `${r.STATE_START}|${r.STATE}|${r.ACTION}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
    stats,
  };
}

// ───────────────────────── Prozessfeld-Kommentare ─────────────────────────

/** Sucht Kommentar-/Bemerkungsfelder in Prozessfeldern (Struktur variiert je Prozess). */
export function processComments(json: unknown): Array<{ field: string; value: string }> {
  const out: Array<{ field: string; value: string }> = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (depth > 6 || v === null || v === undefined) return;
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    if (typeof v === "object") {
      const o = v as Record<string, unknown>;
      const label = dec(o.LABEL ?? o.NAME ?? o.FIELDNAME ?? o.TITLE ?? "");
      const value = o.VALUE ?? o.FIELDVALUE ?? o.DEFAULTVALUE;
      if (label && typeof value !== "object" && /kommentar|bemerkung|notiz|anmerkung|hinweis|begründung|beschreibung|text/i.test(label)) {
        const s = dec(value);
        if (s) out.push({ field: label, value: s });
      }
      for (const [k, x] of Object.entries(o)) walk(x, path ? `${path}.${k}` : k, depth + 1);
    }
  };
  walk(json, "", 0);
  const seen = new Set<string>();
  return out.filter((c) => (seen.has(c.field + c.value) ? false : (seen.add(c.field + c.value), true)));
}

// ───────────────────────── Haupt-Export ─────────────────────────

export async function exportTicket(opts: ExportTicketOptions): Promise<{ ok: boolean; dir: string | null; data: TicketExport | null; error?: string }> {
  const t0 = Date.now();
  const rawDeps: ExportDeps = { ...defaultDeps(), ...(opts.deps ?? {}) } as ExportDeps;
  // Tests/Altpfad: wer fetchDoc vorgibt, aber kein downloadDoc, bekommt den Puffer-Pfad.
  if (opts.deps?.fetchDoc && !opts.deps?.downloadDoc) delete rawDeps.downloadDoc;
  const timings: Record<string, number> = {};
  // Messung je Datasec-Aufruf: Anzahl, Summe ms, max ms, Bytes (nur Telemetrie, ändert kein Verhalten)
  const calls: Record<string, { n: number; ms: number; max: number; bytes: number }> = {};
  const deps = { ...rawDeps } as ExportDeps;
  for (const k of ["ticketByNr", "ticketDetail", "notes", "chat", "stateHist", "links", "processFields", "searchDocs", "fetchDoc", "downloadDoc", "pdfText", "profile"] as const) {
    const fn = rawDeps[k] as unknown as (...a: unknown[]) => Promise<unknown>;
    if (typeof fn !== "function") continue;
    (deps as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
      const st = Date.now();
      try {
        const r = await fn(...a);
        const b = k === "fetchDoc" ? ((r as DocFetch)?.bytes?.length ?? 0) : k === "downloadDoc" ? ((r as DownloadResult)?.bytes ?? 0) : 0;
        const c = (calls[k] ??= { n: 0, ms: 0, max: 0, bytes: 0 });
        const d = Date.now() - st;
        c.n++; c.ms += d; c.max = Math.max(c.max, d); c.bytes += b;
        return r;
      } catch (e) {
        const c = (calls[k] ??= { n: 0, ms: 0, max: 0, bytes: 0 });
        c.n++; c.ms += Date.now() - st;
        throw e;
      }
    };
  }
  const lap = (k: string, s: number) => (timings[k] = Date.now() - s);
  const warnings: string[] = [];
  const gaps: string[] = [];

  // 1) Ticket-Kern
  let s = Date.now();
  let ticket: Record<string, string | undefined> | null = null;
  if (opts.ticketid) {
    const d = await deps.ticketDetail(opts.ticketid);
    ticket = d.ticket;
    if (!d.ok && !ticket) return { ok: false, dir: null, data: null, error: d.error ?? "Ticket nicht gefunden" };
  } else if (opts.ticketnr) {
    const d = await deps.ticketByNr(opts.ticketnr);
    ticket = d.ticket;
    if (!d.ok || !ticket) return { ok: false, dir: null, data: null, error: d.error ?? "Ticket nicht gefunden" };
  } else {
    return { ok: false, dir: null, data: null, error: "ticketnr oder ticketid nötig" };
  }
  const T: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(ticket ?? {})) T[k] = v === undefined ? undefined : dec(v);
  const ticketnr = T.ticketnr || opts.ticketnr || "";
  const ticketid = T.ticketid || opts.ticketid || "";
  if (!ticketnr || !ticketid) return { ok: false, dir: null, data: null, error: "ticketnr/ticketid nicht auflösbar" };
  lap("ticket", s);

  const created = normTime(T.create_on);
  const updated = normTime(T.update_on) || created;
  const fromDay = created.slice(0, 10);
  const toDay = (updated > created ? updated : created).slice(0, 10);

  // 2) parallel: Notizen, Links, Prozessfelder, Chat, Profil, Anlagen-Index
  s = Date.now();
  const [notesR, linksR, procR, chatR, profile] = await Promise.all([
    deps.notes(ticketnr).catch((e) => ({ ok: false, json: null, errorText: String(e) }) as SoapLike),
    deps.links(ticketid).catch((e) => ({ ok: false, json: null, errorText: String(e) }) as SoapLike),
    deps.processFields(ticketnr).catch((e) => ({ ok: false, json: null, errorText: String(e) }) as SoapLike),
    deps.chat(`${fromDay} 00:00:00`, `${toDay} 23:59:59`, ticketnr).catch((e) => ({ ok: false, json: null, errorText: String(e) }) as SoapLike),
    T.partnerid ? deps.profile(T.partnerid, ticketid) : Promise.resolve(null),
  ]);
  lap("notes_links_process_chat_profile", s);

  // Kommentare
  const comments: TicketExport["comments"] = [];
  if (soapOk(notesR)) {
    const arr = ((notesR.json as Record<string, unknown>)?.ANOTES ?? []) as Array<Record<string, unknown>>;
    for (const n of arr) {
      const om = dec(n.NAME).match(/^([0-9A-Za-z]{2}-\d{6}-[0-9A-Za-z]+),/);
      comments.push({
        origin: om ? om[1] : null,
        own: !om || om[1] === ticketnr,
        initials: dec(n.INITIALS) || null,
        type: dec(n.CATEGORY) ? `notiz:${dec(n.CATEGORY)}` : "notiz",
        at: normTime(n.CREATE_ON),
        author: dec(n.NAME_RAW) || null,
        login: dec(n.CREATE_BY) || null,
        postkorb: dec(n.TICKETGROUP) || null,
        category: dec(n.CATEGORY) || null,
        text: dec(n.NOTE).replace(/\r\n/g, "\n"),
        id: dec(n.NOTEID) || null,
        source: "getTicketNotes",
      });
    }
  } else warnings.push(`Notizen: ${errOf(notesR)}`);

  const normTxt = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();
  let chat: unknown = null;
  if (soapOk(chatR)) {
    chat = chatR.json;
    const rows = rowsOf(chatR.json).length ? rowsOf(chatR.json) : (((chatR.json as Record<string, unknown>)?.ANOTES ?? []) as Array<Record<string, unknown>>);
    for (const c of rows) {
      const tn = dec(c.TICKETNR);
      if (tn && tn !== ticketnr) continue;
      comments.push({
        type: "chat",
        at: normTime(c.CREATE_ON ?? c.DATE ?? c.CREATED),
        author: dec(c.NAME_RAW ?? c.NAME ?? c.CREATE_BY) || null,
        login: dec(c.CREATE_BY) || null,
        postkorb: dec(c.TICKETGROUP) || null,
        category: null,
        text: dec(c.NOTE ?? c.MESSAGE ?? c.TEXT),
        id: dec(c.NOTEID ?? c.ID) || null,
        source: "getNewTicketChatNotes",
      });
    }
  } else {
    const e = errOf(chatR);
    gaps.push(`Chat-Nachrichten: nicht lesbar (${e || "Fehler"}).`);
  }

  let processFields: unknown = null;
  if (soapOk(procR)) {
    processFields = procR.json ?? procR.returnText ?? null;
    for (const pc of processComments(procR.json)) {
      comments.push({ type: "prozessfeld", at: "", author: null, login: null, postkorb: null, category: pc.field, text: pc.value, id: null, source: "getTicketProcessFields" });
    }
  } else gaps.push(`Prozessfelder: ${errOf(procR) || "nicht lesbar"} (bei freien Tickets normal).`);

  if (T.description && !comments.some((c) => normTxt(c.text).startsWith(normTxt(T.description!).slice(0, 200)))) {
    comments.push({ type: "beschreibung", at: created, author: null, login: T.create_by ?? null, postkorb: null, category: null, text: T.description, id: null, source: "ticket.description" });
  }

  const links: TicketExport["links"] = [];
  if (soapOk(linksR)) for (const r of rowsOf(linksR.json)) links.push({ ticketid: dec(r.TICKETID) });
  else warnings.push(`Verknüpfungen: ${errOf(linksR)}`);
  // Verknüpfte Tickets: Kopf + Notizen übernehmen (Kontext, z. B. Folge-Mails als freie Tickets)
  for (const l of links.slice(0, 20)) {
    try {
      const d = await deps.ticketDetail(l.ticketid);
      const LT = d.ok && d.ticket ? d.ticket : null;
      if (!LT) continue;
      l.ticketnr = dec(LT.TICKETNR ?? LT.ticketnr) || null;
      l.subject = dec(LT.SUBJECT ?? LT.subject ?? LT.KEYWORD ?? LT.keyword) || null;
      l.created = normTime(LT.CREATE_ON ?? LT.create_on) || null;
      l.state = dec(LT.STATE_TEXT ?? LT.state ?? LT.STATE) || null;
      if (l.ticketnr) {
        const nr2 = await deps.notes(l.ticketnr);
        const arr2 = soapOk(nr2) ? ((((nr2.json as Record<string, unknown>)?.ANOTES ?? []) as Array<Record<string, unknown>>)) : [];
        const seen = new Set(comments.map((c) => (c.id ? `id:${c.id}` : `t:${c.at}|${normTxt(c.text)}`)));
        let added = 0;
        for (const n of arr2) {
          const nid = dec(n.NOTEID);
          const at2 = normTime(n.CREATE_ON);
          const txt2 = dec(n.NOTE).replace(/\r\n/g, "\n");
          if (seen.has(`id:${nid}`) || comments.some((c) => c.at === at2 && normTxt(c.text) === normTxt(txt2))) continue;
          added++;
          comments.push({
            type: `notiz:verknuepft:${l.ticketnr}`,
            at: normTime(n.CREATE_ON),
            author: dec(n.NAME_RAW) || null,
            login: dec(n.CREATE_BY) || null,
            postkorb: dec(n.TICKETGROUP) || null,
            category: dec(n.CATEGORY) || null,
            text: dec(n.NOTE).replace(/\r\n/g, "\n"),
            id: dec(n.NOTEID) || null,
            source: "getTicketNotes(verknüpft)",
          });
        }
        l.notes = added;
      }
    } catch (e) {
      warnings.push(`Verknüpftes Ticket ${l.ticketid}: ${String(e)}`);
    }
  }

  // 3) Statushistorie
  s = Date.now();
  const hist = await stateHistoryFor(deps, ticketid, fromDay, toDay, opts.maxHistoryDays ?? 120, warnings, gaps);
  lap("state_history", s);
  timings.history_days = hist.stats.days;
  timings.history_days_cached = hist.stats.cached;

  // 4) Dokumente (gestreamt auf die Platte; Namen kurz mit Endung; keine Obergrenze außer opts.maxDocs)
  s = Date.now();
  const outBase = opts.outDir ?? defaultExportDir();
  const dir = join(outBase, safeName(ticketnr, 40));
  const anlDir = join(dir, "anlagen");
  mkdirSync(anlDir, { recursive: true });
  const includeFiles = opts.includeFiles !== false;
  const textMode = opts.textMode ?? "separate";
  const maxDocs = opts.maxDocs && opts.maxDocs > 0 ? opts.maxDocs : Number.POSITIVE_INFINITY;
  const pdfMax = opts.pdfTextMaxBytes ?? 100 * 1024 * 1024;
  const attachments: ExportedAttachment[] = [];
  const textSections: Array<{ ref: string; title: string; text: string }> = [];
  const docRows: Array<{ type: string; row: Record<string, string> }> = [];
  for (const documentType of ["TICKETANLAGEN", "TICKETARCHIV"]) {
    for (let start = 1; start < 100_000; start += 100) {
      const r = await deps.searchDocs({ documentType, field: "TICKETID", value: ticketid, start, max: 100 });
      if (!r.ok) {
        if (r.httpStatus !== 404) warnings.push(`${documentType}-Suche: ${r.error ?? r.httpStatus}`);
        break;
      }
      const rows = parseDocumentIndexXml(r.text);
      for (const row of rows) docRows.push({ type: documentType, row });
      const total = Number((r.text.match(/total="(\d+)"/) ?? [])[1] ?? rows.length);
      if (start + 100 > total || rows.length === 0) break;
    }
  }
  const seenCid = new Set<string>();
  const uniq = docRows.filter((d) => d.row.COLLECTID && !seenCid.has(d.row.COLLECTID) && (seenCid.add(d.row.COLLECTID), true));
  uniq.sort((a, b) => (timeFromCollectid(a.row.COLLECTID) ?? a.row.CREATE_ON ?? "").localeCompare(timeFromCollectid(b.row.COLLECTID) ?? b.row.CREATE_ON ?? ""));
  if (uniq.length > maxDocs) gaps.push(`Anlagen: ${uniq.length} gefunden, nur die ersten ${maxDocs} exportiert (maxDocs).`);

  /** Dokument holen: gestreamt (downloadDoc) oder – in Tests/Altpfad – über fetchDoc. Datei liegt danach unter tmpAbs. */
  const getDoc = async (documentType: string, collectid: string, tmpAbs: string): Promise<{ ok: boolean; bytes: number; sha256: string | null; quickXor: string | null; contentType: string | null; text?: string; pdf: boolean; error?: string }> => {
    if (deps.downloadDoc) {
      const r = await deps.downloadDoc({ documentType, collectid, destPath: tmpAbs }).catch((e) => ({ ok: false, error: String(e) }) as DownloadResult);
      if (!r.ok) return { ok: false, bytes: 0, sha256: null, quickXor: null, contentType: r.contentType ?? null, pdf: false, error: r.error ?? "Abruf fehlgeschlagen" };
      return { ok: true, bytes: r.bytes, sha256: r.sha256, quickXor: r.quickXor, contentType: r.contentType, text: r.isBinary ? undefined : r.text, pdf: r.isBinary && (/pdf/i.test(r.contentType ?? "") || startsWithPdf(tmpAbs)) };
    }
    const f = await deps.fetchDoc({ documentType, collectid }).catch((e) => ({ ok: false, bytes: null, contentType: null, error: String(e) }) as DocFetch);
    if (!f.ok || !f.bytes) return { ok: false, bytes: 0, sha256: null, quickXor: null, contentType: f.contentType, pdf: false, error: f.error ?? "Abruf fehlgeschlagen" };
    writeFileSync(tmpAbs, f.bytes);
    return { ok: true, bytes: f.bytes.length, sha256: createHash("sha256").update(f.bytes).digest("hex"), quickXor: quickXorBase64(f.bytes), contentType: f.contentType, text: f.text, pdf: isPdfBytes(f.bytes, f.contentType) };
  };
  const extract = async (abs: string, bytes: number): Promise<{ text: string; note: string }> => {
    if (bytes > pdfMax) return { text: "", note: `zu groß für Textauszug (${Math.round(bytes / 1e6)} MB > ${Math.round(pdfMax / 1e6)} MB)` };
    try {
      return await deps.pdfText(readFileSync(abs));
    } catch (e) {
      return { text: "", note: `Textauszug fehlgeschlagen: ${String(e).slice(0, 120)}` };
    }
  };
  const keepOrDrop = (tmpAbs: string, finalRel: string): string | null => {
    if (!includeFiles) {
      rmSync(tmpAbs, { force: true });
      return null;
    }
    renameSync(tmpAbs, join(dir, finalRel));
    return finalRel;
  };
  const addText = (ref: string, title: string, text: string, relBase: string): string => {
    if (textMode === "combined") {
      textSections.push({ ref, title, text });
      return `texte.md#${ref}`;
    }
    const rel = `${relBase}.txt`;
    writeFileSync(join(dir, rel), text, "utf8");
    return rel;
  };

  let n = 0;
  for (const { type, row } of uniq.slice(0, maxDocs === Number.POSITIVE_INFINITY ? undefined : maxDocs)) {
    n++;
    const cid = row.COLLECTID;
    const at = timeFromCollectid(cid) ?? normTime(row.CREATE_ON);
    const a: ExportedAttachment = {
      documentType: type,
      collectid: cid,
      betreff: row.BETREFF ?? "",
      createBy: row.CREATE_BY ?? "",
      createOn: row.CREATE_ON ?? "",
      at,
      kanal: row.EINGANGSKANAL ?? "",
      direction: "unknown",
      directionBasis: "",
      headers: {},
      file: null,
      textFile: null,
      bytes: 0,
      textChars: 0,
      extractNote: "",
      containsBankData: false,
      mailAttachments: [],
    };
    const tmpAbs = join(anlDir, `.dl-${n}`);
    const f = await getDoc(type, cid, tmpAbs);
    let text = "";
    if (f.ok) {
      a.bytes = f.bytes;
      a.sha256 = f.sha256 ?? undefined;
      a.quickXor = f.quickXor ?? undefined;
      const ext = f.pdf ? "pdf" : (extOf(`x.${row.FILETYP || ""}`) || (f.text !== undefined ? "txt" : "bin"));
      const finalRel = `anlagen/${docFileName(n, at, row.BETREFF || cid, ext)}`;
      a.plannedFile = finalRel;
      if (f.pdf) {
        const x = await extract(tmpAbs, f.bytes);
        text = x.text;
        a.extractNote = x.note;
      } else if (f.text) {
        text = f.text;
        a.extractNote = "text";
      } else a.extractNote = "kein Text (kein PDF)";
      a.file = keepOrDrop(tmpAbs, finalRel);
      a.textChars = text.length;
      if (text) {
        a.textFile = addText(`d${String(n).padStart(2, "0")}`, `${String(n).padStart(2, "0")} · ${fmtDe(at)} · ${row.BETREFF || cid}`, text, finalRel.replace(/\.[a-z0-9]+$/, ""));
        a.headers = parseMailHeaders(text);
        a.containsBankData = hasBankData(text);
      }
    } else {
      rmSync(tmpAbs, { force: true });
      a.error = f.error ?? "Abruf fehlgeschlagen";
      a.extractNote = "fetch_failed";
    }
    const dirn = classifyMailDirection(row, a.headers, OWN_MAIL_DOMAINS);
    a.direction = dirn.direction;
    a.directionBasis = dirn.basis;
    a.directionStatus = dirn.status;
    a.directionConfidence = dirn.konfidenz;
    a.directionEvidence = dirn.evidence;
    a.sentAt = parseHeaderDateLocal(a.headers.date);
    a.updateBy = row.UPDATE_BY ?? "";
    a.barcode = row.BARCODE ?? "";
    a.ticketLogin = row.TICKET_LOGIN ? dec(row.TICKET_LOGIN) : null;
    a.ablegen = row.ABLEGEN ?? "";
    a.kategorie = row.KATEGORIE ?? "";
    // Dateianhänge der Mail (alle Seiten)
    if (Number(row.ATTACHMENTCOUNT || 0) > 0) {
      const arows: Array<Record<string, string>> = [];
      let aerr: { httpStatus: number; error?: string } | null = null;
      for (let start = 1; start < 10_000; start += 100) {
        const r = await deps.searchDocs({ documentType: "ATTACHMENTS", field: "ORIG_COLLECTID", value: cid, start, max: 100 });
        if (!r.ok) {
          aerr = { httpStatus: r.httpStatus, error: r.error };
          break;
        }
        const rows = parseDocumentIndexXml(r.text);
        arows.push(...rows);
        const total = Number((r.text.match(/total="(\d+)"/) ?? [])[1] ?? rows.length);
        if (start + 100 > total || rows.length === 0) break;
      }
      let k = 0;
      for (const ar of arows) {
        k++;
        const acid = ar.COLLECTID;
        const fname = ar.FILENAME || acid;
        const ma: ExportedAttachment["mailAttachments"][number] = { collectid: acid, filename: fname, file: null, textFile: null, bytes: 0, containsBankData: false };
        const tmpA = join(anlDir, `.dl-${n}-${k}`);
        const af = await getDoc("ATTACHMENTS", acid, tmpA);
        if (af.ok) {
          ma.bytes = af.bytes;
          ma.sha256 = af.sha256 ?? undefined;
          ma.quickXor = af.quickXor ?? undefined;
          if (opts.skipSignatureImages && isSignatureImage(fname, af.bytes)) {
            rmSync(tmpA, { force: true });
            ma.skipped = "Signaturbild/Logo (klein) – weggelassen";
          } else {
            const finalRel = `anlagen/${mailAttachmentFileName(n, k, fname, af.pdf ? "pdf" : "bin")}`;
            ma.plannedFile = finalRel;
            if (af.pdf) {
              const x = await extract(tmpA, af.bytes);
              if (x.text) {
                ma.textFile = addText(`d${String(n).padStart(2, "0")}-${k}`, `${String(n).padStart(2, "0")}-${k} · Anhang ${fname}`, x.text, finalRel.replace(/\.[a-z0-9]+$/, ""));
                ma.containsBankData = hasBankData(x.text);
              }
            }
            ma.file = keepOrDrop(tmpA, finalRel);
          }
        } else {
          rmSync(tmpA, { force: true });
          ma.error = af.error ?? "Abruf fehlgeschlagen";
        }
        a.mailAttachments.push(ma);
      }
      if (aerr && aerr.httpStatus !== 404) warnings.push(`ATTACHMENTS zu ${cid}: ${aerr.error ?? aerr.httpStatus}`);
      else if (aerr && arows.length === 0) gaps.push(`Mail ${cid}: ATTACHMENTCOUNT=${row.ATTACHMENTCOUNT}, aber keine Einzelanhänge abrufbar (Anhänge stecken evtl. im PDF).`);
    }
    (a as ExportedAttachment & { _text?: string })._text = text;
    attachments.push(a);
  }
  if (textMode === "combined" && textSections.length) {
    const md = [
      `# Texte zu Ticket ${ticketnr}`,
      "",
      "_Textauszüge aller Dokumente und Mail-Anhänge (Bankdaten geschwärzt; Originale in anlagen/)._",
      "",
      ...textSections.flatMap((t) => [`<a id="${t.ref}"></a>`, `## ${t.title}`, "", redactBank(t.text), ""]),
    ].join("\n");
    writeFileSync(join(dir, "texte.md"), md, "utf8");
  }
  lap("documents", s);

  // 4b) Mitschreiber-Protokoll + Ableitungen (Akteure, Postkorb-Historie)
  s = Date.now();
  const watch = (() => {
    try {
      return deps.watchEvents(ticketid, ticketnr);
    } catch (e) {
      warnings.push(`Mitschreiber-Protokoll nicht lesbar: ${String(e)}`);
      return { events: [] as WatchEvent[], startedAt: null as string | null };
    }
  })();
  const loginName = new Map<string, string>();
  for (const c of comments) if (c.login && c.author && !loginName.has(c.login)) loginName.set(c.login, c.author);
  const noteLites: NoteLite[] = comments
    .filter((c) => c.at && c.source === "getTicketNotes")
    .map((c) => ({ at: c.at, login: c.login, author: c.author, postkorb: c.postkorb, origin: c.origin ?? null, own: c.own !== false, id: c.id }));
  const docLites: DocLite[] = attachments.map((a) => ({
    at: a.at,
    sentAt: a.sentAt ?? null,
    login: a.createBy,
    updateBy: a.updateBy ?? "",
    direction: a.direction,
    isMail: a.direction !== "unknown",
    betreff: a.betreff,
    ticketLogin: a.ticketLogin ?? null,
    documentType: a.documentType,
  }));
  const histLites: HistLite[] = hist.rows.map((h) => ({ at: h.STATE_START, end: h.STATE_END || null, state: h.STATE, stateText: h.STATE_TEXT, action: h.ACTION }));
  const attr: StateAttribution[] = attributeStates(histLites, {
    ticket: { create_by: T.create_by, create_on: created, update_by: T.update_by, update_on: updated },
    notes: noteLites,
    docs: docLites,
    watch: watch.events,
    nameFor: (l) => (l ? loginName.get(l) ?? null : null),
  });
  const pkHist = buildPostkorbHistory({
    ticket: { postkorb: T.postkorb, ticketmailbox: T.ticketmailbox, update_on: updated, create_on: created },
    notes: noteLites,
    docs: docLites,
    hist: histLites,
    histAttr: attr,
    watch: watch.events,
  });
  lap("derive", s);
  const markOf = (p: Provenance): string => (p.status === "verifiziert" ? "✔ verifiziert" : p.status === "abgeleitet" ? `≈ abgeleitet (${p.konfidenz ?? "niedrig"})` : "? unbekannt");
  const actorStr = (a: { actor: string | null; login: string | null }) => (a.actor ? `${a.actor}${a.login && a.login !== a.actor ? ` (${a.login})` : ""}` : null);

  // 5) Timeline
  const tl: TimelineEvent[] = [];
  tl.push({
    at: created,
    kind: "created",
    actor: T.create_by ?? null,
    postkorb: null,
    title: `Ticket angelegt: „${T.subject ?? ""}“ (Schlagwort ${T.keyword ?? "-"}, Kategorie ${T.category ?? "-"}, Kanal ${T.channel ?? "-"})`,
  });
  for (const c of comments) {
    if (!c.at) continue;
    tl.push({
      at: c.at,
      kind: c.type === "chat" ? "chat" : "note",
      actor: c.author ? `${c.author}${c.login ? ` (${c.login})` : ""}` : c.login,
      postkorb: c.postkorb,
      title:
        c.type === "chat"
          ? "Chat-Nachricht"
          : c.type === "beschreibung"
            ? "Ticketbeschreibung"
            : c.own === false && c.origin
              ? `Kommentar/Notiz im verknüpften Ticket ${c.origin}`
              : c.type.startsWith("notiz:verknuepft:")
                ? `Kommentar/Notiz im verknüpften Ticket ${c.type.slice(17)}`
                : c.category
                  ? `Kommentar/Notiz (Kategorie ${c.category})`
                  : "Kommentar/Notiz",
      text: c.text,
      ref: c.id ?? undefined,
    });
  }
  for (const [hi, h] of hist.rows.entries()) {
    const act = h.ACTION;
    const at_ = attr[hi];
    const st = h.STATE.toUpperCase();
    let kind: TimelineEvent["kind"] = "state";
    if (st === "CLOSED" || st === "CLOSED_LINKED" || /abschlie/i.test(act)) kind = "closed";
    else if (st.startsWith("REOPEN") || /wieder ge/i.test(act)) kind = "reopen";
    else if (st === "REMINDER" || /wiedervorlage/i.test(act)) kind = "reminder";
    else if (st === "FORWARD" || /weiterleit/i.test(act)) kind = "forward";
    else if (/^weiter |folgeticket|beauftrag|prüfung|versand/i.test(act)) kind = "process";
    else if (/verkn/i.test(act)) kind = "link";
    if (st === "REMINDER_ENDED") kind = "reminder";
    tl.push({
      at: h.STATE_START,
      kind,
      actor: actorStr(at_),
      mark: markOf(at_),
      detail: `Akteur: ${at_.basis}${at_.endedBy ? `; Status beendet durch ${actorStr(at_.endedBy)} (${at_.endedBy.basis})` : ""}`,
      title: `${act || "Aktion"} → Status „${h.STATE_TEXT || h.STATE}“${h.STATE_END ? ` (bis ${fmtDe(h.STATE_END)})` : ""}`,
    });
  }
  for (const a of attachments) {
    const text = (a as ExportedAttachment & { _text?: string })._text ?? "";
    const kind: TimelineEvent["kind"] = a.direction === "in" ? "mail_in" : a.direction === "out" ? "mail_out" : "document";
    const hdr = [a.headers.from && `Von: ${a.headers.from}`, a.headers.to && `An: ${a.headers.to}`, a.headers.cc && `Cc: ${a.headers.cc}`].filter(Boolean).join(" | ");
    const files = a.mailAttachments.length ? `\nMail-Anhänge: ${a.mailAttachments.map((m) => m.filename).join(", ")}` : "";
    tl.push({
      at: a.at,
      kind,
      actor: a.createBy,
      mark: a.direction === "unknown" ? undefined : markOf({ status: (a.directionStatus as Provenance["status"]) ?? "abgeleitet", konfidenz: a.directionConfidence as Provenance["konfidenz"], basis: a.directionBasis }),
      detail: a.direction === "unknown" ? undefined : `Richtung: ${a.directionBasis}`,
      title: `${kind === "mail_in" ? "Mail-Eingang" : kind === "mail_out" ? "Mail-Ausgang" : "Dokument"}: „${a.betreff}“${hdr ? ` — ${hdr}` : ""}`,
      text: text ? mailBody(text) + files : `(kein Text: ${a.extractNote}${a.error ? `, ${a.error}` : ""})${files}`,
      ref: a.textFile ?? a.file ?? a.collectid,
    });
  }
  for (const l of links) tl.push({ at: l.created ?? "", kind: "link", title: `Verknüpft mit ${l.ticketnr ? `Ticket ${l.ticketnr}` : `Ticket-ID ${l.ticketid}`}${l.subject ? ` „${l.subject}“` : ""}${l.notes ? ` (${l.notes} eigene Notizen übernommen)` : " (Notizen identisch mit Hauptticket)"}` });
  for (const w of pkHist.wechsel) {
    tl.push({
      at: w.vermutlichUm ?? w.zwischen[1],
      kind: "postkorb",
      actor: w.akteur,
      mark: markOf(w),
      detail: `${w.basis}${w.vermutlichUm ? "" : `; Zeitpunkt nur eingegrenzt: zwischen ${fmtDe(w.zwischen[0])} und ${fmtDe(w.zwischen[1])}`}${w.akteurBasis ? `; Akteur: ${w.akteurBasis}` : ""}`,
      title: `Postkorb-Wechsel „${w.von}“ → „${w.nach}“${w.vermutlichUm ? "" : ` (spätestens ${fmtDe(w.zwischen[1])})`}`,
    });
  }
  for (const e of watch.events) {
    if (e.type === "change" && e.field === "bearbeiter") {
      tl.push({ at: e.update_on ?? e.t, kind: "watch", actor: e.update_by ?? null, mark: "✔ verifiziert", detail: "Mitschreiber (Ticket-Feld update_by)", title: `Bearbeiter-Wechsel laut Mitschreiber: ${e.from || "?"} → ${e.to || "?"}` });
    }
  }
  const order: Record<string, number> = { created: 0, mail_in: 1, document: 2, note: 3, chat: 3, mail_out: 4, process: 5, forward: 5, postkorb: 5, state: 6, reminder: 6, watch: 6, link: 7, reopen: 8, closed: 9 };
  tl.sort((x, y) => (x.at || "9999").localeCompare(y.at || "9999") || (order[x.kind] ?? 5) - (order[y.kind] ?? 5));

  // 6) Zusammenfassung (deterministisch, ohne Bankdaten)
  const closedRows = hist.rows.filter((h) => /^CLOSED/i.test(h.STATE));
  const closedAt = closedRows.length ? closedRows[closedRows.length - 1].STATE_START : /geschlossen/i.test(T.state ?? "") ? updated : null;
  const durMs = closedAt ? Date.parse(closedAt.replace(" ", "T")) - Date.parse(created.replace(" ", "T")) : null;
  const fmtDur = (ms: number | null) => {
    if (ms === null || !Number.isFinite(ms)) return null;
    const h = Math.round(ms / 36e5);
    return h < 48 ? `${h} h` : `${Math.round((ms / 864e5) * 10) / 10} Tage`;
  };
  const firstIn = attachments.find((a) => a.direction === "in");
  const firstNote = comments.filter((c) => c.at).sort((a, b) => a.at.localeCompare(b.at))[0];
  const lastNote = comments.filter((c) => c.at && c.type !== "chat").sort((a, b) => a.at.localeCompare(b.at)).pop();
  const finalPk = T.ticketmailbox || T.postkorb;
  const postkorbSeq: string[] = pkHist.segmente.map((x) => x.postkorb);
  const actors = [
    ...new Set([
      ...(comments.filter((c) => c.own !== false).map((c) => c.author).filter(Boolean) as string[]),
      ...attr.filter((a) => a.actor && (a.status === "verifiziert" || a.konfidenz === "hoch" || a.konfidenz === "mittel")).map((a) => a.actor as string),
    ]),
  ].filter((n) => !/^System/i.test(n));
  const keySteps = tl
    .filter((e) => e.kind !== "state" || /E-Mail|Weiter|Beauftrag/i.test(e.title))
    .filter((e) => e.at)
    .slice(0, 40)
    .map((e) => `${fmtDe(e.at)} ${e.title}${e.kind === "note" && e.text ? `: ${redactBank(e.text).replace(/\s+/g, " ").slice(0, 160)}` : ""}${e.actor && e.kind === "note" ? ` [${e.actor}]` : ""}`);
  const summary = {
    ausloeser: redactBank(
      [
        `${T.keyword ?? ""} via ${T.channel ?? "?"}`,
        firstIn ? `Mail „${firstIn.betreff}“` : null,
        firstNote ? `erste Notiz: ${firstNote.text.replace(/\s+/g, " ").slice(0, 240)}` : null,
      ]
        .filter(Boolean)
        .join(" — ")
    ),
    schritte: keySteps,
    ergebnis: redactBank(
      `Status ${T.state ?? "?"}${closedAt ? ` seit ${fmtDe(closedAt)}` : ""}${lastNote ? `; letzte Notiz (${lastNote.author ?? lastNote.login}): ${lastNote.text.replace(/\s+/g, " ").slice(0, 240)}` : ""}`
    ),
    dauer: fmtDur(durMs),
    dauerStunden: durMs !== null && Number.isFinite(durMs) ? Math.round((durMs / 36e5) * 10) / 10 : null,
    geschlossenAm: closedAt,
    postkorbVerlauf: postkorbSeq,
    postkorbWechsel: pkHist.wechsel,
    beteiligte: actors,
    zaehler: {
      kommentare: comments.filter((c) => c.type !== "chat").length,
      chat: comments.filter((c) => c.type === "chat").length,
      mailsEin: attachments.filter((a) => a.direction === "in").length,
      mailsAus: attachments.filter((a) => a.direction === "out").length,
      dokumente: attachments.length,
      mailAnhaenge: attachments.reduce((n, a) => n + a.mailAttachments.length, 0),
      statuswechsel: hist.rows.length,
      wiedervorlagen: hist.rows.filter((h) => /^REMINDER$/i.test(h.STATE)).length,
      weiterleitungen: hist.rows.filter((h) => /^FORWARD$/i.test(h.STATE)).length,
      wiedereroeffnet: hist.rows.filter((h) => /^REOPEN/i.test(h.STATE)).length,
      verknuepfungen: links.length,
    },
  };

  const containsBankData =
    attachments.some((a) => a.containsBankData || a.mailAttachments.some((m) => m.containsBankData)) || comments.some((c) => hasBankData(c.text));

  const tAttr = tally(attr);
  const tPk = tally(pkHist.wechsel);
  const mailAtt = attachments.filter((a) => a.direction !== "unknown");
  const tDir = tally(mailAtt.map((a) => ({ status: (a.directionStatus as Provenance["status"]) ?? "abgeleitet", konfidenz: a.directionConfidence as Provenance["konfidenz"] })));
  const ownNotes = comments.filter((c) => c.source === "getTicketNotes" && c.own !== false);
  const foreignNotes = comments.filter((c) => c.source === "getTicketNotes" && c.own === false);
  const noteCats: Record<string, number> = {};
  for (const c of ownNotes) noteCats[c.category || "(ohne Kategorie)"] = (noteCats[c.category || "(ohne Kategorie)"] ?? 0) + 1;
  const watchForTicket = watch.events.length;
  const datenherkunft = {
    legende: "verifiziert = von Datasec bzw. Mitschreiber explizit geliefert; abgeleitet = aus Zeitnähe/Kontext erschlossen (Konfidenz hoch|mittel|niedrig); unbekannt = keine Spur",
    statuswechsel_akteur: tAttr,
    postkorb_wechsel: { ...tPk, segmente: pkHist.segmente.length },
    mail_richtung: tDir,
    kommentare: {
      notizen_dieses_ticket: ownNotes.length,
      notizen_aus_verknuepften_tickets: foreignNotes.length,
      notiz_kategorien: noteCats,
      chat: comments.filter((c) => c.type === "chat").length,
      prozessfeld_kommentare: comments.filter((c) => c.type === "prozessfeld").length,
      ticketbeschreibung: comments.filter((c) => c.type === "beschreibung").length,
    },
    mitschreiber: { ereignisse_zu_diesem_ticket: watchForTicket, protokoll_seit: watch.startedAt },
    quellen: {
      statuswechsel_akteur: "REST ticket.create_by/update_by (nur passender Zeitpunkt), Mitschreiber (update_by), sonst Notiz/Mail zur selben Zeit (SOAP getTicketNotes CREATE_BY, TICKETANLAGEN CREATE_BY)",
      postkorb: "SOAP getTicketNotes.TICKETGROUP (nur Notizen dieses Tickets), TICKETARCHIV.TICKET_LOGIN, REST ticket.postkorb, Mitschreiber",
      mail_richtung: "TICKETANLAGEN.BARCODE (Posteingang), CREATE_BY (Import-Login), Mail-Header Von/An + Absenderdomain",
    },
  };
  gaps.push(
    `Status-Akteure: Datasec liefert für Statuszeilen keinen Bearbeiter. Belegt: ${tAttr.verifiziert}, abgeleitet (hoch ${tAttr.abgeleitet_hoch} / mittel ${tAttr.abgeleitet_mittel} / niedrig ${tAttr.abgeleitet_niedrig}), unbekannt ${tAttr.unbekannt}.`,
    `Postkorb-Historie: Datasec liefert keine. ${pkHist.segmente.length} Postkorb-Segment(e) aus Datasec-Feldern belegt; Wechsel: verifiziert ${tPk.verifiziert}, abgeleitet ${tPk.abgeleitet_hoch + tPk.abgeleitet_mittel + tPk.abgeleitet_niedrig}. Zeitpunkt/Akteur von Wechseln sind nur eingegrenzt bzw. vermutet, außer der Mitschreiber hat sie gesehen.`,
    `Mail-Richtung: Datasec hat kein Richtungsfeld. Verifiziert über Systemmerkmal (+Header) ${tDir.verifiziert} von ${mailAtt.length}, abgeleitet ${tDir.abgeleitet_hoch + tDir.abgeleitet_mittel + tDir.abgeleitet_niedrig}, unklar ${tDir.unbekannt}.`,
    "Interne Bemerkungen: Datasec kennt keinen eigenen Kanal dafür. Die Ticket-Notizen (getTicketNotes, mit Kategorie-Feld) sind die internen Bemerkungen; dazu Chat, Prozessfeld-Texte und Ticketbeschreibung. Kommentare an Dokumenten/Mails sind über die API nicht lesbar.",
    watch.startedAt
      ? watchForTicket
        ? `Mitschreiber-Protokoll (seit ${watch.startedAt}): ${watchForTicket} Ereignis(se) zu diesem Ticket eingearbeitet.`
        : created < watch.startedAt
          ? `Mitschreiber-Protokoll läuft erst seit ${watch.startedAt}; dieses Ticket lag davor (keine Protokolleinträge).`
          : "Mitschreiber-Protokoll ohne Einträge zu diesem Ticket (keine Änderung seit Start beobachtet)."
      : "Mitschreiber-Protokoll noch nicht aktiv (keine Zeitreihe vorhanden)."
  );

  const context = {
    mandant: profile?.mandant ?? (T.partnerid ? T.partnerid.split(".")[0] : null),
    unit: profile?.unit ?? null,
    partnerid: T.partnerid ?? null,
    address: profile?.address ?? null,
    tenant: profile?.tenant ?? null,
    keyword: T.keyword ?? null,
    category: T.category ?? null,
    postkorb: finalPk ?? null,
    process: T.process ?? null,
    step: T.step ?? null,
    channel: T.channel ?? null,
    priority: T.priority ?? null,
    reminderdate: T.reminderdate ?? null,
    type: T.type ?? null,
    search_type: T.search_type ?? null,
  };

  const data: TicketExport = {
    exportVersion: EXPORT_VERSION,
    exportedAt: deps.now().toISOString(),
    env: process.env.DATASEC_ENV_LABEL ?? "",
    ticketnr,
    ticketid,
    ticket: T,
    context,
    comments: comments.sort((a, b) => (a.at || "9999").localeCompare(b.at || "9999")),
    stateHistory: hist.rows.map((h, hi) => ({
      at: h.STATE_START,
      end: h.STATE_END || null,
      state: h.STATE,
      stateText: h.STATE_TEXT,
      action: h.ACTION,
      actor: attr[hi].actor,
      actorLogin: attr[hi].login,
      actorStatus: attr[hi].status,
      actorConfidence: attr[hi].konfidenz ?? null,
      actorBasis: attr[hi].basis,
      endedBy: attr[hi].endedBy ?? null,
    })),
    postkorbHistory: pkHist,
    watch: { eventsForTicket: watchForTicket, coverageSince: watch.startedAt, used: watchForTicket > 0 },
    datenherkunft,
    links,
    processFields,
    chat,
    attachments: attachments.map((a) => {
      const { _text, ...rest } = a as ExportedAttachment & { _text?: string };
      void _text;
      return rest;
    }),
    timeline: tl,
    summary,
    containsBankData,
    gaps,
    warnings,
    timings: { ...timings, totalMs: Date.now() - t0 },
    callStats: calls,
  };

  writeFileSync(join(dir, "ticket.json"), JSON.stringify(data, null, 2), "utf8");
  writeFileSync(join(dir, "timeline.md"), renderTimeline(data), "utf8");
  return { ok: true, dir, data };
}

export function renderTimeline(d: TicketExport): string {
  const c = d.context as Record<string, unknown>;
  const addr = c.address as { street?: string | null; houseNumber?: string | null; postalCode?: string | null; city?: string | null; verified?: boolean } | null;
  const tenant = c.tenant as { name?: string | null; verified?: boolean } | null;
  const unit = c.unit as { swenr?: string | null; sgenr?: string | null; smenr?: string | null } | null;
  const L: string[] = [];
  L.push(`# Ticket ${d.ticketnr} — ${d.ticket.subject ?? ""}`);
  L.push("");
  L.push(`- Schlagwort: ${c.keyword ?? "-"} | Kategorie: ${c.category ?? "-"} | Kanal: ${c.channel ?? "-"} | Typ: ${c.type ?? "-"}`);
  L.push(`- Postkorb (aktuell): ${c.postkorb ?? "-"} | Prozess: ${c.process || "-"} | Schritt: ${c.step || "-"}`);
  L.push(`- Status: ${d.ticket.state ?? "-"} | angelegt: ${fmtDe(normTime(d.ticket.create_on))} | geschlossen: ${d.summary.geschlossenAm ? fmtDe(String(d.summary.geschlossenAm)) : "-"} | Dauer: ${d.summary.dauer ?? "-"}`);
  L.push(`- Mandant: ${c.mandant ?? "-"} | WE: ${unit?.swenr ?? "-"} | Gebäude: ${unit?.sgenr ?? "-"} | Einheit: ${unit?.smenr ?? "-"} | PARTNERID: ${c.partnerid ?? "-"}`);
  if (addr?.street) L.push(`- Objekt: ${addr.street} ${addr.houseNumber ?? ""}${addr.postalCode ? `, ${addr.postalCode} ${addr.city ?? ""}` : ""}${addr.verified ? "" : " (Hinweis aus Dokumenten, nicht verifiziert)"}`);
  if (tenant?.name) L.push(`- Mieter: ${tenant.name}${tenant.verified ? "" : " (aus Dokumenten, nicht verifiziert)"}`);
  if (d.containsBankData) L.push(`- ⚠ Rohanlagen enthalten Bankdaten (IBAN o. ä.); hier geschwärzt.`);
  L.push("");
  L.push("## Verlauf");
  L.push("");
  L.push("_Herkunft von Akteur/Richtung/Postkorb: **✔ verifiziert** = von Datasec bzw. Mitschreiber geliefert · **≈ abgeleitet (Konfidenz)** = aus Zeitnähe/Kontext erschlossen · **? unbekannt**. Notiz-Verfasser, Mail-Inhalte und Zeiten stammen direkt aus Datasec._");
  L.push("");
  for (const e of d.timeline) {
    const icon: Record<string, string> = { created: "🆕", note: "📝", chat: "💬", mail_in: "📥", mail_out: "📤", document: "📄", state: "🔄", forward: "➡️", reminder: "⏰", process: "⚙️", link: "🔗", reopen: "↩️", closed: "✅", postkorb: "🗂️", watch: "👁️" };
    const meta = [e.actor && `von ${e.actor}`, e.postkorb && `Postkorb ${e.postkorb}`].filter(Boolean).join(", ");
    L.push(`### ${icon[e.kind] ?? "•"} ${e.at ? fmtDe(e.at) : "(ohne Zeit)"} — ${redactBank(e.title)}${meta ? ` (${meta})` : ""}${e.mark ? ` [${e.mark}]` : ""}`);
    if (e.detail) L.push(`\n_${redactBank(e.detail)}_`);
    if (e.text) {
      L.push("");
      L.push(
        redactBank(e.text)
          .split("\n")
          .map((x) => `> ${x}`)
          .join("\n")
      );
    }
    if (e.ref && /^anlagen\//.test(e.ref)) L.push(`\n_Datei: ${e.ref}_`);
    L.push("");
  }
  const pf = d.comments.filter((x) => x.type === "prozessfeld");
  if (pf.length) {
    L.push("## Prozessfeld-Kommentare (ohne Zeitstempel)");
    for (const p of pf) L.push(`- **${p.category}:** ${redactBank(p.text)}`);
    L.push("");
  }
  const dh = d.datenherkunft as { statuswechsel_akteur?: Record<string, number>; postkorb_wechsel?: Record<string, number>; mail_richtung?: Record<string, number>; kommentare?: Record<string, unknown>; mitschreiber?: Record<string, unknown> };
  const fmtT = (t?: Record<string, number>) => (t ? `✔ ${t.verifiziert} · ≈ hoch ${t.abgeleitet_hoch} / mittel ${t.abgeleitet_mittel} / niedrig ${t.abgeleitet_niedrig} · ? ${t.unbekannt}` : "-");
  L.push("## Datenherkunft");
  L.push("");
  L.push(`- Status-Akteure: ${fmtT(dh.statuswechsel_akteur)}`);
  L.push(`- Postkorb-Wechsel: ${fmtT(dh.postkorb_wechsel)} (Segmente: ${dh.postkorb_wechsel?.segmente ?? 0})`);
  L.push(`- Mail-Richtung: ${fmtT(dh.mail_richtung)}`);
  const kk = dh.kommentare ?? {};
  L.push(`- Kommentare: Notizen ${kk.notizen_dieses_ticket ?? 0}, aus verknüpften Tickets ${kk.notizen_aus_verknuepften_tickets ?? 0}, Chat ${kk.chat ?? 0}, Prozessfeld ${kk.prozessfeld_kommentare ?? 0}, Beschreibung ${kk.ticketbeschreibung ?? 0}`);
  L.push(`- Mitschreiber: ${dh.mitschreiber?.ereignisse_zu_diesem_ticket ?? 0} Ereignis(se), Protokoll seit ${dh.mitschreiber?.protokoll_seit ?? "—"}`);
  L.push("");
  const pkh = d.postkorbHistory;
  if (pkh.segmente.length) {
    L.push("## Postkorb-Verlauf");
    L.push("");
    for (const sg of pkh.segmente) L.push(`- **${sg.postkorb}** — belegt ${fmtDe(sg.erstBelegt)}${sg.zuletztBelegt !== sg.erstBelegt ? ` bis ${fmtDe(sg.zuletztBelegt)}` : ""} (${sg.belege} Beleg(e): ${sg.quellen.join(", ")})`);
    for (const w of pkh.wechsel) L.push(`- ➜ ${w.von} → ${w.nach}: ${w.vermutlichUm ? `vermutlich ${fmtDe(w.vermutlichUm)}` : `zwischen ${fmtDe(w.zwischen[0])} und ${fmtDe(w.zwischen[1])}`}${w.akteur ? `, Akteur ${w.akteur}` : ""} [${w.status === "verifiziert" ? "✔ verifiziert" : `≈ abgeleitet (${w.konfidenz})`}]`);
    L.push("");
  }
  L.push("## Zusammenfassung");
  L.push("");
  L.push(`- **Auslöser:** ${d.summary.ausloeser}`);
  L.push(`- **Ergebnis:** ${d.summary.ergebnis}`);
  L.push(`- **Dauer:** ${d.summary.dauer ?? "unbekannt"}`);
  L.push(`- **Postkorb-Verlauf:** ${(d.summary.postkorbVerlauf as string[]).join(" → ") || "-"}`);
  L.push(`- **Beteiligte:** ${(d.summary.beteiligte as string[]).join(", ") || "-"}`);
  L.push(`- **Zähler:** ${Object.entries(d.summary.zaehler as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  L.push("- **Schritte:**");
  for (const s of d.summary.schritte as string[]) L.push(`  1. ${s}`);
  L.push("");
  if (d.gaps.length || d.warnings.length) {
    L.push("## Lücken / Hinweise");
    for (const g of [...d.gaps, ...d.warnings]) L.push(`- ${g}`);
  }
  return L.join("\n") + "\n";
}

// ───────────────────────── Batch ─────────────────────────

export interface BatchFilter {
  keyword?: string; // like erlaubt (*)
  category?: string; // clientseitig (enthält, case-insensitive)
  postkorb?: string; // LOGIN
  state?: string; // S.STATE-Code, Default CLOSED
  createdFrom?: string; // YYYY-MM-DD
  createdTo?: string;
  mandant?: string; // PARTNERID-Prefix
  subjectLike?: string;
}

export function batchFilters(f: BatchFilter): rest.RestFilter[] {
  const out: rest.RestFilter[] = [];
  const st = f.state === undefined ? "CLOSED" : f.state;
  if (st) out.push({ field: "S.STATE", op: "=", val: st });
  if (f.keyword) out.push({ field: "KEYWORD", op: /[*?]/.test(f.keyword) ? "like" : "=", val: f.keyword });
  if (f.postkorb) out.push({ field: "LOGIN", op: "=", val: f.postkorb });
  if (f.createdFrom) out.push({ field: "CREATE_ON", op: ">=", val: f.createdFrom });
  if (f.createdTo) out.push({ field: "CREATE_ON", op: "<=", val: f.createdTo.length === 10 ? `${f.createdTo} 23:59:59` : f.createdTo });
  if (f.mandant) out.push({ field: "PARTNERID", op: "like", val: `${f.mandant.replace(/\.$/, "")}.*` });
  if (f.subjectLike) out.push({ field: "SUBJECT", op: "like", val: f.subjectLike });
  return out;
}

function csv(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const INDEX_COLUMNS = [
  "ticketnr", "ticketid", "keyword", "category", "postkorb", "state", "create_on", "closed_on", "dauer_h",
  "mandant", "swenr", "partnerid", "adresse", "mieter", "kommentare", "mails_ein", "mails_aus", "dokumente",
  "bankdaten_in_rohanlagen", "ordner", "ok", "fehler", "dauer_export_ms",
] as const;

export async function exportTickets(opts: {
  filter: BatchFilter;
  max?: number;
  start?: number;
  outDir?: string;
  batchName?: string;
  includeFiles?: boolean;
  maxDocs?: number;
  maxHistoryDays?: number;
  skip?: (t: rest.TicketSummary) => boolean; // z. B. Postkorb-Sperre
  search?: typeof rest.searchTickets;
  exportOne?: typeof exportTicket;
  deps?: Partial<ExportDeps>;
}): Promise<{ ok: boolean; dir: string; indexFile: string; total: number | null; exported: number; failed: number; skipped: number; rows: Array<Record<string, unknown>>; error?: string }> {
  const t0 = Date.now();
  const max = Math.min(Math.max(opts.max ?? 10, 1), 500);
  const search = opts.search ?? rest.searchTickets;
  const exportOne = opts.exportOne ?? exportTicket;
  const name = safeName(opts.batchName || `batch-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`, 80);
  const dir = join(opts.outDir ?? defaultExportDir(), name);
  mkdirSync(dir, { recursive: true });
  const indexFile = join(dir, "index.csv");
  const filters = batchFilters(opts.filter);
  const tickets: rest.TicketSummary[] = [];
  let total: number | null = null;
  let start = opts.start ?? 1;
  const cat = opts.filter.category?.toLowerCase();
  for (let page = 0; page < 50 && tickets.length < max; page++) {
    const r = await search({ start, max: 100, filters, timeoutMs: 60_000 });
    if (!r.ok) return { ok: false, dir, indexFile, total, exported: 0, failed: 0, skipped: 0, rows: [], error: r.error ?? `HTTP ${r.httpStatus}` };
    total = r.total;
    for (const t of r.tickets) {
      if (cat && !dec(t.category).toLowerCase().includes(cat)) continue;
      tickets.push(t);
      if (tickets.length >= max) break;
    }
    if (r.tickets.length < 100) break;
    start += 100;
  }
  const rows: Array<Record<string, unknown>> = [];
  let failed = 0;
  let skipped = 0;
  for (const t of tickets) {
    if (opts.skip?.(t)) {
      skipped++;
      continue;
    }
    const s = Date.now();
    const r = await exportOne({
      ticketid: t.ticketid,
      ticketnr: t.ticketnr,
      outDir: dir,
      includeFiles: opts.includeFiles,
      maxDocs: opts.maxDocs,
      maxHistoryDays: opts.maxHistoryDays,
      deps: opts.deps,
    }).catch((e) => ({ ok: false, dir: null, data: null, error: String(e) }));
    if (!r.ok || !r.data) failed++;
    const d = r.data;
    const c = (d?.context ?? {}) as Record<string, unknown>;
    const addr = c.address as { street?: string | null; houseNumber?: string | null } | null;
    const ten = c.tenant as { name?: string | null } | null;
    const unit = c.unit as { swenr?: string | null } | null;
    const z = (d?.summary.zaehler ?? {}) as Record<string, number>;
    rows.push({
      ticketnr: dec(t.ticketnr),
      ticketid: t.ticketid,
      keyword: dec(t.keyword),
      category: dec(t.category),
      postkorb: dec(c.postkorb ?? t.postkorb),
      state: dec(t.state),
      create_on: normTime(t.create_on),
      closed_on: d?.summary.geschlossenAm ?? "",
      dauer_h: d?.summary.dauerStunden ?? "",
      mandant: c.mandant ?? "",
      swenr: unit?.swenr ?? "",
      partnerid: c.partnerid ?? "",
      adresse: addr?.street ? `${addr.street} ${addr.houseNumber ?? ""}`.trim() : "",
      mieter: ten?.name ?? "",
      kommentare: z.kommentare ?? "",
      mails_ein: z.mailsEin ?? "",
      mails_aus: z.mailsAus ?? "",
      dokumente: z.dokumente ?? "",
      bankdaten_in_rohanlagen: d ? (d.containsBankData ? "JA" : "nein") : "",
      ordner: d ? safeName(d.ticketnr, 40) : "",
      ok: r.ok ? "ja" : "nein",
      fehler: r.error ?? "",
      dauer_export_ms: Date.now() - s,
    });
  }
  const lines = [INDEX_COLUMNS.join(";"), ...rows.map((r) => INDEX_COLUMNS.map((k) => csv(r[k])).join(";"))];
  writeFileSync(indexFile, "\ufeff" + lines.join("\r\n") + "\r\n", "utf8");
  writeFileSync(
    join(dir, "batch.json"),
    JSON.stringify({ exportVersion: EXPORT_VERSION, filter: opts.filter, datasecFilters: filters, total, exported: rows.length - failed, failed, skipped, elapsedMs: Date.now() - t0 }, null, 2),
    "utf8"
  );
  return { ok: true, dir, indexFile, total, exported: rows.length - failed, failed, skipped, rows };
}
