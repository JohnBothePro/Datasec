/**
 * Partner profile: Mieter-Name, Objekt-Adresse, Einheit/SWENR und Mandant zu einer PARTNERID.
 *
 * Quellen (in dieser Reihenfolge):
 *  1. Cache (Memory + data/partner-profile-cache.json)
 *  2. SOAP getPartnerMasterdata (§2.5.3.3) — verifizierte Daten. Scheitert Datasec dort (Stand 06.12.2026:
 *     generischer Fehler auch für erfundene IDs), wird ein Circuit-Breaker gesetzt, damit nicht jeder Aufruf
 *     Zeit verliert. Der Breaker läuft nach MASTERDATA_RETRY_MS ab, dann wird wieder versucht.
 *  3. Fallback Dokumente: Betreff-Zeilen ("Subject:"/"Betreff:") der E-Mail-PDFs in TICKETANLAGEN (eigenes Ticket),
 *     MIETERAKTE (voller Schlüssel) und OBJEKTAKTE (Gebäude). Ergebnis ist ein HINWEIS (verified:false) mit Belegen.
 *
 * PARTNERID-Aufbau (an MIETERAKTE-Index verifiziert): BUKRS.SWENR.SGENR.SMENR.RECNNR,
 * z.B. 1401.587.6.443.47 = BUKRS 1401, SWENR 587, SGENR 6, SMENR 443, RECNNR 47. BUKRS = Mandant.
 */
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as stammdaten from "./stammdaten.js";
import * as documents from "./documents.js";
import * as rest from "./rest.js";
import { repoFile } from "./helpers/envelope.js";

export interface ParsedPartnerId {
  raw: string;
  bukrs: string;
  swenr?: string;
  sgenr?: string;
  smenr?: string;
  recnnr?: string;
  segments: number;
}

export function parsePartnerId(raw: string | undefined | null): ParsedPartnerId | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const parts = s.split(".").map((p) => p.trim());
  if (parts.some((p) => !/^[0-9A-Za-z]+$/.test(p))) return null;
  if (parts.length === 5) {
    return { raw: s, bukrs: parts[0], swenr: parts[1], sgenr: parts[2], smenr: parts[3], recnnr: parts[4], segments: 5 };
  }
  if (parts.length === 2) return { raw: s, bukrs: parts[0], recnnr: parts[1], segments: 2 };
  if (parts.length >= 1 && parts.length <= 4) {
    return { raw: s, bukrs: parts[0], swenr: parts[1], sgenr: parts[2], smenr: parts[3], segments: parts.length };
  }
  return null;
}

// ───────────────────────── Text-Hinweise ─────────────────────────

export interface AddressHint {
  street: string;
  houseNumber: string;
  count: number;
  docs: string[];
}
export interface NameHint {
  name: string;
  count: number;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, n) => NAMED_ENTITIES[n.toLowerCase()] ?? m);
}

const STREET_SUFFIX =
  "(?:stra(?:ß|ss)e|str\\.|weg|allee|platz|gasse|ring|damm|ufer|chaussee|hof|pfad|steig|markt|wall|brücke|park)";
// Wort(e) + Straßen-Suffix + Hausnummer. Suffix darf direkt am Wort kleben (Schinkelstraße) oder abgekürzt sein (Schinkelstr.19).
const STREET_PREFIX =
  "(?:(?:Am|An der|An den|Auf dem|Auf der|Im|In der|In den|Zum|Zur|Bei|Bei der|Unter den|Obere|Untere|Alte|Alter|Neue|Neuer|Große|Großer|Kleine|Hohe|Lange|Bad|Sankt|St\\.|Dr\\.|Prof\\.)\\s+)?";
const STREET_RE = new RegExp(
  "(?<![\\p{L}])(" +
    STREET_PREFIX +
    "[A-ZÄÖÜ][\\p{L}\\-]*?" +
    STREET_SUFFIX +
    ")\\s*(\\d{1,4}(?:\\s?[a-zA-Z](?![\\p{L}]))?(?:[-/]\\d{1,4}(?:[a-zA-Z](?![\\p{L}]))?)?)",
  "giu"
);
const SUBJECT_LINE_RE = /^[ \t]*(?:Subject|Betreff|Betr\.?)[ \t]*:[ \t]*(.+)$/gim;
const NAME_RE = /\bMieter(?:in)?\s+((?:[A-ZÄÖÜ][\p{L}.\-]+)(?:\s+[A-ZÄÖÜ][\p{L}.\-]+){0,3})/u;

export function normalizeStreetName(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/str\.$/i, "straße").replace(/strasse$/i, "straße");
  s = s.replace(/^(?:WG|AW|FW|Re|Fwd)\s*:\s*/i, "");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function subjectLines(text: string): string[] {
  const out: string[] = [];
  SUBJECT_LINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SUBJECT_LINE_RE.exec(text)) !== null) out.push(m[1].trim());
  return out;
}

/** Straße+Hausnr und Mieter-Namen aus Betreff-Zeilen. Nur Betreff — Signaturen/Briefköpfe sind unzuverlässig. */
export function extractHintsFromText(text: string): {
  addresses: Array<{ street: string; houseNumber: string }>;
  names: string[];
} {
  const addresses: Array<{ street: string; houseNumber: string }> = [];
  const names: string[] = [];
  for (const line of subjectLines(text)) {
    STREET_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = STREET_RE.exec(line)) !== null) {
      const street = normalizeStreetName(m[1]);
      if (street.length < 5) continue;
      addresses.push({ street, houseNumber: m[2].replace(/\s+/g, "") });
    }
    const n = line.match(NAME_RE);
    if (n) names.push(n[1].trim());
  }
  return { addresses, names };
}

export function voteHints(
  perDoc: Array<{ doc: string; addresses: Array<{ street: string; houseNumber: string }>; names: string[] }>
): { addresses: AddressHint[]; names: NameHint[] } {
  const addr = new Map<string, AddressHint>();
  const names = new Map<string, NameHint>();
  for (const d of perDoc) {
    const seenA = new Set<string>();
    for (const a of d.addresses) {
      const k = `${a.street.toLowerCase()}|${a.houseNumber.toLowerCase()}`;
      if (seenA.has(k)) continue;
      seenA.add(k);
      const cur = addr.get(k) ?? { street: a.street, houseNumber: a.houseNumber, count: 0, docs: [] };
      cur.count++;
      cur.docs.push(d.doc);
      addr.set(k, cur);
    }
    const seenN = new Set<string>();
    for (const n of d.names) {
      const k = n.toLowerCase();
      if (seenN.has(k)) continue;
      seenN.add(k);
      const cur = names.get(k) ?? { name: n, count: 0 };
      cur.count++;
      names.set(k, cur);
    }
  }
  const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
  return { addresses: [...addr.values()].sort(byCount), names: [...names.values()].sort(byCount) };
}

// ───────────────────────── Dokument-Index ─────────────────────────

/** Parser für <documents><document collectid=".."><page><index name="X">v</index>…</page></document></documents>. */
export function parseDocumentIndexXml(body: string): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = [];
  const docRe = /<document\b([^>]*)>([\s\S]*?)<\/document>/gi;
  let dm: RegExpExecArray | null;
  while ((dm = docRe.exec(body)) !== null) {
    const row: Record<string, string> = {};
    const cid = dm[1].match(/collectid="([^"]*)"/i);
    if (cid) row.COLLECTID = decodeXml(cid[1]);
    const idxRe = /<index\s+name="([^"]+)"[^>]*>([^<]*)<\/index>/gi;
    let im: RegExpExecArray | null;
    while ((im = idxRe.exec(dm[2])) !== null) {
      if (!(im[1].toUpperCase() in row) || !row[im[1].toUpperCase()]) row[im[1].toUpperCase()] = decodeXml(im[2]);
    }
    rows.push(row);
  }
  return rows;
}

// ───────────────────────── Profil ─────────────────────────

export interface PartnerProfile {
  partnerId: string;
  parsed: ParsedPartnerId | null;
  mandant: string | null;
  unit: { swenr: string | null; sgenr: string | null; smenr: string | null; recnnr: string | null };
  tenant: { name: string | null; firstName: string | null; lastName: string | null; source: "masterdata" | "documents" | null; verified: boolean };
  address: {
    street: string | null;
    houseNumber: string | null;
    postalCode: string | null;
    city: string | null;
    source: "masterdata" | "documents" | null;
    verified: boolean;
  };
  hints?: { addresses: AddressHint[]; names: NameHint[]; docsRead: number };
  masterdata: { tried: boolean; ok: boolean; errorText?: string; skipped?: string; data?: unknown };
  cache: "hit" | "miss";
  elapsedMs: number;
  warnings: string[];
}

export interface ProfileDeps {
  masterdata?: (partnerId: string, timeoutMs: number) => Promise<{ ok: boolean; json: unknown; errorText?: string }>;
  searchDocs?: (opts: { documentType: string; max: number; filters: rest.RestFilter[]; timeoutMs: number }) => Promise<{ ok: boolean; text: string; error?: string }>;
  docText?: (opts: { documentType: string; collectid: string; maxChars: number; timeoutMs: number }) => Promise<{ ok: boolean; text: string }>;
  now?: () => number;
  cachePath?: string | null; // null = kein Disk-Cache
}

export interface ProfileOptions {
  ticketid?: string;
  timeoutMs?: number;
  maxDocs?: number;
  forceMasterdata?: boolean;
  refresh?: boolean;
  /** Rohdaten von getPartnerMasterdata in masterdata.data zurückgeben (nie gecacht: enthält IBAN etc.). */
  includeRaw?: boolean;
  deps?: ProfileDeps;
}

export const MASTERDATA_RETRY_MS = 10 * 60 * 1000;
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
const DOC_TEXT_CHARS = 2500;

let masterdataBreaker: { failedAt: number; errorText: string } | null = null;
export function resetPartnerProfileStateForTests(): void {
  masterdataBreaker = null;
  memory.clear();
  diskCache = null;
}

interface CacheEntry {
  at: number;
  negative?: boolean;
  profile: Omit<PartnerProfile, "cache" | "elapsedMs" | "warnings">;
}
const memory = new Map<string, CacheEntry>();
let diskCache: { path: string; entries: Record<string, CacheEntry> } | null = null;

function cachePath(deps?: ProfileDeps): string | null {
  if (deps && "cachePath" in deps) return deps.cachePath ?? null;
  return process.env.DATASEC_PARTNER_CACHE_PATH?.trim() || repoFile("data/partner-profile-cache.json");
}
function loadDisk(deps?: ProfileDeps): Record<string, CacheEntry> {
  const p = cachePath(deps);
  if (!p) return {};
  if (diskCache && diskCache.path === p) return diskCache.entries;
  let entries: Record<string, CacheEntry> = {};
  try {
    if (existsSync(p)) entries = (JSON.parse(readFileSync(p, "utf8")) as { entries?: Record<string, CacheEntry> }).entries ?? {};
  } catch {
    entries = {};
  }
  diskCache = { path: p, entries };
  return entries;
}
function persistDisk(deps?: ProfileDeps): void {
  const p = cachePath(deps);
  if (!p || !diskCache) return;
  try {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, entries: diskCache.entries }, null, 1), "utf8");
    renameSync(tmp, p);
  } catch {
    /* Cache ist optional */
  }
}

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

export function profileFromMasterdata(json: unknown): Pick<PartnerProfile, "tenant" | "address"> & {
  fields: { swenr: string | null; sgenr: string | null; smenr: string | null; recnnr: string | null; bukrs: string | null };
} | null {
  if (!json || typeof json !== "object") return null;
  const o = json as Record<string, unknown>;
  const d = (o.DATA ?? o.data) as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object" || !Object.keys(d).length) return null;
  const street = str(d.GE_STREET) ?? str(d.STREET);
  const house = str(d.GE_HOUSE_NUM) ?? str(d.HOUSE_NUM);
  const plz = str(d.GE_POST_CODE) ?? str(d.POST_CODE);
  const city = str(d.GE_CITY) ?? str(d.CITY1);
  const first = str(d.NAME_FIRST);
  const last = str(d.NAME_LAST);
  const name = [first, last].filter(Boolean).join(" ") || null;
  return {
    tenant: { name, firstName: first, lastName: last, source: "masterdata", verified: true },
    address: { street, houseNumber: house, postalCode: plz, city, source: "masterdata", verified: true },
    fields: { swenr: str(d.SWENR), sgenr: str(d.SGENR), smenr: str(d.SMENR), recnnr: str(d.RECNNR), bukrs: str(d.BUKRS) },
  };
}

function emptyProfile(partnerId: string, parsed: ParsedPartnerId | null): Omit<PartnerProfile, "cache" | "elapsedMs" | "warnings"> {
  return {
    partnerId,
    parsed,
    mandant: parsed?.bukrs ?? null,
    unit: { swenr: parsed?.swenr ?? null, sgenr: parsed?.sgenr ?? null, smenr: parsed?.smenr ?? null, recnnr: parsed?.recnnr ?? null },
    tenant: { name: null, firstName: null, lastName: null, source: null, verified: false },
    address: { street: null, houseNumber: null, postalCode: null, city: null, source: null, verified: false },
    masterdata: { tried: false, ok: false },
  };
}

const defaultSearch: NonNullable<ProfileDeps["searchDocs"]> = async (o) => {
  const r = await documents.searchByDocumentType({ documentType: o.documentType, max: o.max, filters: o.filters, timeoutMs: o.timeoutMs });
  return { ok: r.ok, text: r.text ?? "", error: r.error };
};
const defaultDocText: NonNullable<ProfileDeps["docText"]> = async (o) => {
  const r = await documents.getDocument({
    documentType: o.documentType,
    indexField: "COLLECTID",
    indexValue: o.collectid,
    format: "text",
    maxTextChars: o.maxChars,
    timeoutMs: o.timeoutMs,
  });
  return { ok: r.ok, text: r.text ?? "" };
};
const defaultMasterdata: NonNullable<ProfileDeps["masterdata"]> = async (id, t) => {
  const r = await stammdaten.getPartnerMasterdata(id, { timeoutMs: t });
  return { ok: r.ok, json: r.json, errorText: r.errorText };
};

type DocSource = { documentType: string; collectid: string; label: string };

async function collectDocSources(
  parsed: ParsedPartnerId,
  ticketid: string | undefined,
  maxDocs: number,
  timeoutMs: number,
  deps: ProfileDeps,
  warnings: string[]
): Promise<DocSource[]> {
  const search = deps.searchDocs ?? defaultSearch;
  const jobs: Array<Promise<DocSource[]>> = [];
  const mk = (documentType: string, filters: rest.RestFilter[], label: string, max: number) =>
    search({ documentType, max, filters: filters.map((f, i) => (i < filters.length - 1 ? { ...f, con: "AND" } : f)), timeoutMs })
      .then((r) => {
        if (!r.ok) {
          if (!/404|No documents/i.test(r.error ?? "")) warnings.push(`${documentType}: ${r.error ?? "Suche fehlgeschlagen"}`);
          return [] as DocSource[];
        }
        return parseDocumentIndexXml(r.text)
          .filter((row) => row.COLLECTID)
          .map((row) => ({ documentType, collectid: row.COLLECTID, label }));
      })
      .catch(() => [] as DocSource[]);
  if (ticketid) jobs.push(mk("TICKETANLAGEN", [{ field: "TICKETID", op: "=", val: ticketid }], "ticket", 2));
  if (parsed.segments === 5) {
    jobs.push(
      mk(
        "MIETERAKTE",
        [
          { field: "BUKRS", op: "=", val: parsed.bukrs },
          { field: "SWENR", op: "=", val: parsed.swenr! },
          { field: "SGENR", op: "=", val: parsed.sgenr! },
          { field: "SMENR", op: "=", val: parsed.smenr! },
          { field: "RECNNR", op: "=", val: parsed.recnnr! },
        ],
        "mieterakte",
        maxDocs
      )
    );
  }
  if (parsed.swenr && parsed.sgenr) {
    jobs.push(
      mk(
        "OBJEKTAKTE",
        [
          { field: "BUKRS", op: "=", val: parsed.bukrs },
          { field: "SWENR", op: "=", val: parsed.swenr },
          { field: "SGENR", op: "=", val: parsed.sgenr },
        ],
        "objektakte",
        maxDocs
      )
    );
  }
  const all = (await Promise.all(jobs)).flat();
  const seen = new Set<string>();
  return all.filter((d) => (seen.has(d.collectid) ? false : (seen.add(d.collectid), true)));
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, worker));
  return out;
}

function cacheKeyFor(partnerId: string, ticketid?: string): string {
  // Ticket-spezifische Anlagen fließen ein; ohne ticketid reicht die PARTNERID.
  return ticketid ? `${partnerId}#${ticketid}` : partnerId;
}

export async function getPartnerProfile(partnerIdRaw: string, opts: ProfileOptions = {}): Promise<PartnerProfile> {
  const started = Date.now();
  const deps = opts.deps ?? {};
  const now = () => (deps.now ? deps.now() : Date.now());
  const timeoutMs = opts.timeoutMs ?? 6_000;
  const warnings: string[] = [];
  const partnerId = partnerIdRaw.trim();
  const parsed = parsePartnerId(partnerId);
  const done = (p: Omit<PartnerProfile, "cache" | "elapsedMs" | "warnings">, cache: "hit" | "miss"): PartnerProfile => ({
    ...p,
    cache,
    elapsedMs: Date.now() - started,
    warnings,
  });

  if (!parsed) {
    warnings.push("PARTNERID nicht auslesbar (erwartet BUKRS.SWENR.SGENR.SMENR.RECNNR).");
    return done(emptyProfile(partnerId, null), "miss");
  }

  // 1. Cache. Ticket-spezifischer Treffer, sonst reiner Partner-Treffer.
  const keys = [cacheKeyFor(partnerId, opts.ticketid), partnerId];
  if (!opts.refresh) {
    const disk = loadDisk(deps);
    for (const k of keys) {
      const e = memory.get(k) ?? disk[k];
      if (!e) continue;
      // Ein Negativ-Eintrag ohne Ticketbezug darf die Ticket-Anlagen-Suche nicht verdecken.
      if (e.negative && k === partnerId && opts.ticketid) continue;
      if (now() - e.at < (e.negative ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS)) {
        memory.set(k, e);
        return done(e.profile, "hit");
      }
    }
  }

  const profile = emptyProfile(partnerId, parsed);

  // 2. Masterdata (mit Circuit-Breaker)
  let rawMasterdata: unknown;
  const md = deps.masterdata ?? defaultMasterdata;
  const breakerOpen = !opts.forceMasterdata && masterdataBreaker && now() - masterdataBreaker.failedAt < MASTERDATA_RETRY_MS;
  if (breakerOpen && masterdataBreaker) {
    profile.masterdata = {
      tried: false,
      ok: false,
      skipped: `getPartnerMasterdata schlug zuletzt fehl (${masterdataBreaker.errorText}); nächster Versuch in ${Math.ceil(
        (MASTERDATA_RETRY_MS - (now() - masterdataBreaker.failedAt)) / 1000
      )}s`,
    };
  } else {
    try {
      const r = await md(partnerId, Math.min(timeoutMs, 5_000));
      const mapped = r.ok ? profileFromMasterdata(r.json) : null;
      if (mapped) {
        masterdataBreaker = null;
        profile.masterdata = { tried: true, ok: true };
        rawMasterdata = (r.json as { DATA?: unknown } | null)?.DATA;
        profile.tenant = mapped.tenant;
        profile.address = mapped.address;
        if (mapped.fields.swenr) profile.unit.swenr = mapped.fields.swenr;
        if (mapped.fields.sgenr) profile.unit.sgenr = mapped.fields.sgenr;
        if (mapped.fields.smenr) profile.unit.smenr = mapped.fields.smenr;
        if (mapped.fields.recnnr) profile.unit.recnnr = mapped.fields.recnnr;
        if (mapped.fields.bukrs) profile.mandant = mapped.fields.bukrs;
      } else {
        const errorText = r.errorText ?? (r.ok ? "leere Antwort" : "Fehler / Timeout");
        profile.masterdata = { tried: true, ok: false, errorText };
        masterdataBreaker = { failedAt: now(), errorText };
      }
    } catch (e) {
      const errorText = e instanceof Error ? e.message : String(e);
      profile.masterdata = { tried: true, ok: false, errorText };
      masterdataBreaker = { failedAt: now(), errorText };
    }
  }

  // 3. Fallback Dokumente
  if (!profile.address.verified) {
    const maxDocs = Math.max(1, Math.min(opts.maxDocs ?? 3, 5));
    try {
      const sources = await collectDocSources(parsed, opts.ticketid, maxDocs, timeoutMs, deps, warnings);
      const textFn = deps.docText ?? defaultDocText;
      const texts = await mapLimit(sources.slice(0, maxDocs * 2 + 2), 4, async (s) => {
        try {
          const r = await textFn({ documentType: s.documentType, collectid: s.collectid, maxChars: DOC_TEXT_CHARS, timeoutMs });
          return { s, ok: r.ok, text: r.text };
        } catch {
          return { s, ok: false, text: "" };
        }
      });
      const perDoc = texts
        .filter((t) => t.ok && t.text)
        .map((t) => ({ doc: `${t.s.label}:${t.s.collectid}`, ...extractHintsFromText(t.text) }));
      const voted = voteHints(perDoc);
      profile.hints = { addresses: voted.addresses.slice(0, 5), names: voted.names.slice(0, 5), docsRead: perDoc.length };
      const best = voted.addresses[0];
      if (best) {
        profile.address = {
          street: best.street,
          houseNumber: best.houseNumber,
          postalCode: null,
          city: null,
          source: "documents",
          verified: false,
        };
      }
      const bestName = voted.names[0];
      if (bestName && !profile.tenant.name) {
        profile.tenant = { name: bestName.name, firstName: null, lastName: null, source: "documents", verified: false };
      }
      if (best) {
        warnings.push(
          "Adresse nur aus Betreffzeilen von E-Mail-Anlagen (Hinweis, nicht verifiziert; PLZ/Ort unbekannt). Verifiziert nur über getPartnerMasterdata."
        );
      } else if (!sources.length) {
        warnings.push("Keine Dokumente zu dieser PARTNERID/Gebäude gefunden.");
      } else {
        warnings.push(`Keine Adresse in ${perDoc.length} gelesenen Dokumenten gefunden.`);
      }
    } catch (e) {
      warnings.push(`Dokument-Fallback fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const found = profile.address.street || profile.tenant.name;
  const entry: CacheEntry = { at: now(), negative: !found, profile };
  const k0 = cacheKeyFor(partnerId, opts.ticketid);
  memory.set(k0, entry);
  const disk = loadDisk(deps);
  // Nur Treffer und Negativ-Einträge ohne Ticketbezug auf Platte, nie Ticket-spezifische Einträge.
  if (!opts.ticketid) {
    disk[partnerId] = entry;
    persistDisk(deps);
  }
  const out = done(profile, "miss");
  if (opts.includeRaw && rawMasterdata !== undefined) out.masterdata = { ...out.masterdata, data: rawMasterdata };
  return out;
}

// ───────────────────────── Ticket-Anreicherung ─────────────────────────

export interface TicketAddressFields {
  address?: PartnerProfile["address"];
  tenant?: PartnerProfile["tenant"];
  unit?: PartnerProfile["unit"];
  mandant?: string | null;
  profileWarning?: string;
}

/** Hängt address/tenant/unit/mandant an Tickets (nutzt partnerid; fehlt sie, wird das Ticket-Detail geladen). */
export async function enrichTicketsWithAddress(
  tickets: Array<Record<string, unknown> & { ticketid?: string; partnerid?: string }>,
  opts: { concurrency?: number; deps?: ProfileDeps; detailFn?: typeof rest.getTicketDetail } = {}
): Promise<{ profiles: number; withAddress: number }> {
  const missing = tickets.filter((t) => t.partnerid === undefined);
  if (missing.length) await rest.enrichTicketsWithDetail(missing as rest.TicketSummary[], opts.concurrency ?? 6, opts.detailFn);
  const byPartner = new Map<string, { ticketid?: string }>();
  for (const t of tickets) {
    const pid = typeof t.partnerid === "string" ? t.partnerid.trim() : "";
    if (pid && !byPartner.has(pid)) byPartner.set(pid, { ticketid: t.ticketid });
  }
  const entries = [...byPartner.entries()];
  const results = new Map<string, PartnerProfile>();
  await mapLimit(entries, opts.concurrency ?? 4, async ([pid, src]) => {
    results.set(pid, await getPartnerProfile(pid, { ticketid: src.ticketid, deps: opts.deps }));
  });
  let withAddress = 0;
  for (const t of tickets) {
    const pid = typeof t.partnerid === "string" ? t.partnerid.trim() : "";
    const p = pid ? results.get(pid) : undefined;
    if (!p) continue;
    t.address = p.address;
    t.tenant = p.tenant;
    t.unit = p.unit;
    t.mandant = p.mandant;
    if (p.address.street) withAddress++;
  }
  return { profiles: results.size, withAddress };
}
