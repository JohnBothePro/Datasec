/**
 * Ableitungen für den Ticket-Export (rein, ohne I/O, testbar).
 *
 * Datasec liefert für Alttickets KEINE Akteure an Statuszeilen und KEINE Postkorb-Historie.
 * Hier wird beides aus Belegen rekonstruiert und jeweils gekennzeichnet:
 *   status "verifiziert" = Datasec (oder der Mitschreiber) hat die Person/den Wert explizit geliefert
 *   status "abgeleitet"  = aus Zeitnähe/Kontext erschlossen, mit Konfidenz hoch|mittel|niedrig
 *   status "unbekannt"   = keine Spur
 */

export type Konfidenz = "hoch" | "mittel" | "niedrig";
export type Status = "verifiziert" | "abgeleitet" | "unbekannt";

export interface Provenance {
  status: Status;
  konfidenz?: Konfidenz;
  basis: string;
}

export interface NoteLite {
  at: string;
  login: string | null;
  author: string | null;
  postkorb: string | null;
  /** Ticketnr, in dem die Notiz geschrieben wurde (Datasec liefert Notizen verknüpfter Tickets mit). */
  origin: string | null;
  own: boolean;
  id: string | null;
}

export interface DocLite {
  at: string; // Archivzeit (COLLECTID)
  sentAt: string | null; // Zeit aus Mail-Header (lokal), falls lesbar
  login: string;
  updateBy: string;
  direction: "in" | "out" | "unknown";
  isMail: boolean;
  betreff: string;
  ticketLogin: string | null; // TICKETARCHIV.TICKET_LOGIN = Postkorb zum Archivzeitpunkt
  documentType: string;
}

export interface HistLite {
  at: string;
  end: string | null;
  state: string;
  stateText: string;
  action: string;
}

export interface WatchEvent {
  type: "change" | "state" | "seen";
  t: string; // Beobachtungszeit (lokal)
  ticketid: string;
  ticketnr?: string;
  field?: string; // postkorb | state | bearbeiter | step | reminderdate
  from?: string | null;
  to?: string | null;
  window?: [string | null, string]; // Änderung liegt in (a, b]
  update_on?: string | null;
  update_by?: string | null;
  // type=state
  state?: string;
  stateText?: string;
  action?: string;
  start?: string;
  end?: string | null;
  actor?: string | null;
  actorBasis?: string | null;
  // type=seen
  postkorb?: string | null;
}

export interface StateAttribution extends Provenance {
  actor: string | null;
  login: string | null;
  endedBy?: { actor: string | null; login: string | null; basis: string } | null;
}

export const SYSTEM_LOGIN = /(mailcold|webk|mailin|mailimport|scan|system|datasec)/i;

// ───────────────────────── Zeit ─────────────────────────

export function ms(t: string | null | undefined): number {
  if (!t) return NaN;
  return Date.parse(t.replace(" ", "T") + "Z");
}
const near = (a: string | null | undefined, b: string | null | undefined, sec: number) => Math.abs(ms(a) - ms(b)) <= sec * 1000;

export function toBerlinNaive(d: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Berlin",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
    .format(d)
    .replace(/\u00a0/g, " ");
}

/** Mail-Header-Datum → lokale Zeit "YYYY-MM-DD HH:MM:SS" (Berlin); null wenn nicht lesbar. */
export function parseHeaderDateLocal(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})[ ,]+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}:${m[6] ?? "00"}`;
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
  const p = Date.parse(t);
  if (Number.isFinite(p)) return toBerlinNaive(new Date(p));
  return null;
}

// ───────────────────────── Status-Akteure ─────────────────────────

export interface AttrCtx {
  ticket: { create_by?: string; create_on?: string; update_by?: string; update_on?: string };
  notes: NoteLite[];
  docs: DocLite[];
  watch: WatchEvent[];
  nameFor(login: string | null | undefined): string | null;
}

interface Cand {
  t: string;
  login: string;
  what: string;
}

function isSystemRow(h: HistLite): boolean {
  return /^(MAIL_IN|REOPEN_MAIL_IN)$/i.test(h.state) || /e-?mail.*eingegangen|eingang.*e-?mail|durch e-mail-eingang/i.test(`${h.action} ${h.stateText}`);
}

export function attributeStates(hist: HistLite[], ctx: AttrCtx): StateAttribution[] {
  const staffCands: Cand[] = [];
  for (const n of ctx.notes) if (n.own && n.login && !SYSTEM_LOGIN.test(n.login)) staffCands.push({ t: n.at, login: n.login, what: "Notiz" });
  for (const d of ctx.docs) {
    if (d.isMail && d.direction === "out" && d.login && !SYSTEM_LOGIN.test(d.login)) staffCands.push({ t: d.sentAt ?? d.at, login: d.login, what: "Mail-Versand" });
  }
  staffCands.sort((a, b) => a.t.localeCompare(b.t));
  const inDocs = ctx.docs.filter((d) => d.isMail && d.direction === "in");

  const first = hist.map((h, i): StateAttribution => {
    const who = (login: string | null) => ({ actor: login ? ctx.nameFor(login) ?? login : null, login });
    // 1) Mitschreiber (Datasec-Feld update_by zum Änderungszeitpunkt)
    const w = ctx.watch.find((e) => e.type === "state" && e.actor && near(e.start, h.at, 2) && (e.state ?? "").toUpperCase() === h.state.toUpperCase());
    if (w) return { ...who(w.actor ?? null), status: "verifiziert", basis: w.actorBasis ?? "Mitschreiber (update_by)" };
    // 2) Ticket angelegt
    if (i === 0 && ctx.ticket.create_by && near(h.at, ctx.ticket.create_on, 5)) return { ...who(ctx.ticket.create_by), status: "verifiziert", basis: "Ticket-Feld create_by" };
    // 3) zuletzt geändert (REST update_by) passt zeitlich
    if (ctx.ticket.update_by && ctx.ticket.update_on && near(h.at, ctx.ticket.update_on, 10) && !hist.slice(i + 1).some((x) => near(x.at, ctx.ticket.update_on, 10) && x.at > h.at)) {
      return { ...who(ctx.ticket.update_by), status: "verifiziert", basis: `Ticket-Feld update_by (zuletzt geändert ${ctx.ticket.update_on}, Δ ${Math.round(Math.abs(ms(h.at) - ms(ctx.ticket.update_on)) / 1000)} s)` };
    }
    const ended = endedBy(h, staffCands, ctx);
    // 4) System: automatischer Mail-Eingang
    if (isSystemRow(h)) {
      const d = inDocs.map((x) => ({ x, dt: Math.abs(ms(x.at) - ms(h.at)) })).filter((o) => o.dt <= 120_000).sort((a, b) => a.dt - b.dt)[0];
      return { actor: "System (Mail-Import)", login: d?.x.login ?? null, status: "abgeleitet", konfidenz: "hoch", basis: "Aktion = automatischer Mail-Eingang" + (d ? ` (Eingangsmail ${d.x.login}, Δ ${Math.round(d.dt / 1000)} s)` : ""), endedBy: ended };
    }
    // 5) Notiz/Mail zur selben Sekunde (Datasec schreibt Notiz und Statuswechsel in einem Schritt)
    const same = staffCands.filter((c) => near(c.t, h.at, 3)).sort((a, b) => Math.abs(ms(a.t) - ms(h.at)) - Math.abs(ms(b.t) - ms(h.at)))[0];
    if (same) return { ...who(same.login), status: "abgeleitet", konfidenz: "hoch", basis: `${same.what} zeitgleich (Δ ${Math.round(Math.abs(ms(same.t) - ms(h.at)) / 1000)} s)`, endedBy: ended };
    // 6) nächste Bearbeiter-Aktion innerhalb des Statusfensters
    const lim = Math.min(Number.isFinite(ms(h.end)) ? ms(h.end) + 3000 : Infinity, ms(h.at) + 30 * 60_000);
    const win = staffCands.find((c) => ms(c.t) >= ms(h.at) - 5000 && ms(c.t) <= lim);
    if (win) {
      const dt = ms(win.t) - ms(h.at);
      return { ...who(win.login), status: "abgeleitet", konfidenz: dt <= 10 * 60_000 ? "mittel" : "niedrig", basis: `nächste Bearbeiter-Aktion im Statusfenster: ${win.what} (+${fmtDelta(dt)})`, endedBy: ended };
    }
    // 6b) knapp außerhalb des Fensters (≤ 2 min nach Start): niedrige Konfidenz
    const late = staffCands.find((c) => ms(c.t) > ms(h.at) && ms(c.t) - ms(h.at) <= 2 * 60_000);
    if (late) return { ...who(late.login), status: "abgeleitet", konfidenz: "niedrig", basis: `nächste Bearbeiter-Aktion kurz danach: ${late.what} (+${fmtDelta(ms(late.t) - ms(h.at))}, außerhalb des Statusfensters)`, endedBy: ended };
    return { actor: null, login: null, status: "unbekannt", basis: "keine zeitnahe Notiz/Mail eines Bearbeiters", endedBy: ended };
  });
  // Nachlauf: Statuszeilen, die in derselben Sekunde entstehen (z. B. „Wieder geöffnet durch Verknüpfung“ + „Freies Ticket verknüpft“),
  // stammen von derselben Aktion → bestes Ergebnis der Gruppe übernehmen.
  const rank = (a: StateAttribution) => (a.status === "verifiziert" ? 5 : a.status === "unbekannt" ? 0 : a.konfidenz === "hoch" ? 4 : a.konfidenz === "mittel" ? 3 : 2);
  return first.map((a, i) => {
    let best = a;
    hist.forEach((h2, j) => {
      if (j !== i && Math.abs(ms(h2.at) - ms(hist[i].at)) <= 2000 && !isSystemRow(hist[i]) && rank(first[j]) > rank(best) && first[j].actor && !/^System/.test(first[j].actor ?? "")) best = first[j];
    });
    if (best === a) return a;
    return { ...best, status: best.status === "verifiziert" ? "abgeleitet" : best.status, konfidenz: best.status === "verifiziert" ? "hoch" : best.konfidenz, basis: `gleichzeitige Statuszeile (≤ 2 s) derselben Aktion: ${best.basis}`, endedBy: a.endedBy ?? best.endedBy };
  });
}

function endedBy(h: HistLite, cands: Cand[], ctx: AttrCtx): StateAttribution["endedBy"] {
  if (!h.end) return null;
  const c = cands.filter((x) => near(x.t, h.end, 5)).sort((a, b) => Math.abs(ms(a.t) - ms(h.end)) - Math.abs(ms(b.t) - ms(h.end)))[0];
  if (!c) return null;
  return { actor: ctx.nameFor(c.login) ?? c.login, login: c.login, basis: `${c.what} zum Ende des Status (Δ ${Math.round(Math.abs(ms(c.t) - ms(h.end)) / 1000)} s)` };
}

function fmtDelta(msDelta: number): string {
  const s = Math.round(msDelta / 1000);
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 360) / 10} h`;
}

// ───────────────────────── Postkorb-Historie ─────────────────────────

export interface PkPoint {
  t: string;
  pk: string;
  src: string;
  verified: boolean;
}
export interface PkSegment {
  postkorb: string;
  erstBelegt: string;
  zuletztBelegt: string;
  belege: number;
  quellen: string[];
}
export interface PkChange extends Provenance {
  von: string;
  nach: string;
  zwischen: [string, string];
  vermutlichUm: string | null;
  akteur: string | null;
  akteurBasis: string | null;
}
export interface PostkorbHistory {
  segmente: PkSegment[];
  wechsel: PkChange[];
  hinweis: string;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function buildPostkorbHistory(args: {
  ticket: { postkorb?: string; ticketmailbox?: string; update_on?: string; create_on?: string };
  notes: NoteLite[];
  docs: DocLite[];
  hist: HistLite[];
  histAttr: StateAttribution[];
  watch: WatchEvent[];
}): PostkorbHistory {
  const pts: PkPoint[] = [];
  for (const n of args.notes) if (n.own && n.postkorb) pts.push({ t: n.at, pk: norm(n.postkorb), src: `Notiz (${n.author ?? n.login ?? "?"})`, verified: true });
  for (const d of args.docs) if (d.ticketLogin) pts.push({ t: d.at, pk: norm(d.ticketLogin), src: "Beleg TICKETARCHIV.TICKET_LOGIN", verified: true });
  for (const e of args.watch) {
    if (e.type === "change" && e.field === "postkorb" && e.to) pts.push({ t: e.update_on ?? e.t, pk: norm(e.to), src: "Mitschreiber", verified: true });
    if (e.type === "seen" && e.postkorb) pts.push({ t: e.update_on ?? e.t, pk: norm(e.postkorb), src: "Mitschreiber", verified: true });
  }
  const cur = args.ticket.ticketmailbox || args.ticket.postkorb;
  if (cur) pts.push({ t: args.ticket.update_on || "9999-12-31 00:00:00", pk: norm(cur), src: "Ticket aktuell (REST)", verified: true });
  pts.sort((a, b) => a.t.localeCompare(b.t));

  const segs: PkSegment[] = [];
  for (const p of pts) {
    const last = segs[segs.length - 1];
    if (last && last.postkorb === p.pk) {
      last.zuletztBelegt = p.t;
      last.belege++;
      if (!last.quellen.includes(p.src)) last.quellen.push(p.src);
    } else segs.push({ postkorb: p.pk, erstBelegt: p.t, zuletztBelegt: p.t, belege: 1, quellen: [p.src] });
  }

  const forwards = args.hist.map((h, i) => ({ h, a: args.histAttr[i] })).filter(({ h }) => /^FORWARD$/i.test(h.state) || /weiterleit/i.test(h.action));
  const wechsel: PkChange[] = [];
  for (let i = 0; i + 1 < segs.length; i++) {
    const a = segs[i];
    const b = segs[i + 1];
    const win: [string, string] = [a.zuletztBelegt, b.erstBelegt];
    // verifiziert: Mitschreiber hat den Wechsel mit alt→neu gesehen
    const wv = args.watch.find((e) => e.type === "change" && e.field === "postkorb" && e.to && norm(e.to) === b.postkorb && e.from && norm(e.from) === a.postkorb);
    if (wv) {
      wechsel.push({ von: a.postkorb, nach: b.postkorb, zwischen: wv.window ? [wv.window[0] ?? win[0], wv.window[1]] : win, vermutlichUm: wv.update_on ?? wv.t, akteur: wv.update_by ?? null, akteurBasis: "Mitschreiber (update_by)", status: "verifiziert", basis: "Mitschreiber hat Postkorb alt→neu beobachtet" });
      continue;
    }
    const inWin = forwards.filter(({ h }) => h.at >= win[0] && h.at <= win[1]);
    if (inWin.length === 1) {
      const f = inWin[0];
      wechsel.push({ von: a.postkorb, nach: b.postkorb, zwischen: win, vermutlichUm: f.h.at, akteur: f.a?.actor ?? null, akteurBasis: f.a ? `${f.a.basis}${f.a.konfidenz ? ` (${f.a.konfidenz})` : ""}` : null, status: "abgeleitet", konfidenz: "mittel", basis: "Postkorb je Beleg ändert sich; genau eine Weiterleitung im Zeitfenster" });
    } else if (inWin.length > 1) {
      const f = inWin[inWin.length - 1];
      wechsel.push({ von: a.postkorb, nach: b.postkorb, zwischen: win, vermutlichUm: f.h.at, akteur: f.a?.actor ?? null, akteurBasis: f.a ? f.a.basis : null, status: "abgeleitet", konfidenz: "niedrig", basis: `Postkorb je Beleg ändert sich; ${inWin.length} Weiterleitungen im Zeitfenster (letzte gewählt)` });
    } else {
      const lastNote = args.notes.filter((n) => n.own && n.login && n.at <= win[0] && n.postkorb && norm(n.postkorb) === a.postkorb).pop();
      wechsel.push({ von: a.postkorb, nach: b.postkorb, zwischen: win, vermutlichUm: null, akteur: lastNote ? lastNote.author ?? lastNote.login : null, akteurBasis: lastNote ? "Verfasser der letzten Notiz im alten Postkorb (Vermutung)" : null, status: "abgeleitet", konfidenz: "niedrig", basis: "Postkorb je Beleg ändert sich; keine Weiterleitung im Zeitfenster (Zeitpunkt nur eingegrenzt)" });
    }
  }
  return {
    segmente: segs,
    wechsel,
    hinweis:
      "Postkorb-Punkte stammen aus Datasec-Feldern (Notiz TICKETGROUP des eigenen Tickets, TICKETARCHIV.TICKET_LOGIN, Mitschreiber, aktueller Stand). Wechsel zwischen zwei Punkten sind eingegrenzt; Zeitpunkt/Akteur nur abgeleitet, außer der Mitschreiber hat ihn gesehen.",
  };
}

// ───────────────────────── Mail-Richtung ─────────────────────────

export interface DirectionResult {
  direction: "in" | "out" | "unknown";
  status: Status;
  konfidenz?: Konfidenz;
  basis: string;
  evidence: string[];
}

export function classifyMailDirection(
  row: Record<string, string>,
  headers: { from?: string; to?: string; cc?: string },
  ownDomains: RegExp
): DirectionResult {
  const by = (row.CREATE_BY ?? "").toLowerCase();
  const kanal = (row.EINGANGSKANAL ?? "").toUpperCase();
  const barcode = row.BARCODE ?? "";
  const subj = row.BETREFF ?? "";
  const isMail = kanal === "EMAIL" || kanal === "E-MAIL" || kanal === "MAIL" || /MAIL/i.test(barcode) || !!headers.from || /^(AW|RE|WG|FW|FWD)_/i.test(subj);
  if (!isMail) return { direction: "unknown", status: "unbekannt", basis: "kein Mail-Dokument erkennbar", evidence: [] };

  const ev: string[] = [];
  // Datasec-Systemmerkmale: Posteingang vergibt Barcode ("…MAIL…"), Import-Login legt an
  const sysIn = /MAIL/i.test(barcode);
  const sysLogin = SYSTEM_LOGIN.test(by);
  if (sysIn) ev.push(`Posteingangs-Barcode ${barcode} (Datasec)`);
  if (sysLogin) ev.push(`angelegt durch Import-Login ${row.CREATE_BY}`);
  let hdr: "in" | "out" | null = null;
  if (headers.from) {
    const fromOwn = ownDomains.test(headers.from.toLowerCase());
    const toOwn = ownDomains.test((headers.to ?? "").toLowerCase());
    if (fromOwn && !toOwn) {
      hdr = "out";
      ev.push(`Absender eigene Adresse (${headers.from})`);
    } else if (!fromOwn && toOwn) {
      hdr = "in";
      ev.push(`Absender extern an eigene Adresse (${headers.from})`);
    } else if (fromOwn && toOwn) ev.push("Absender und Empfänger intern");
  }
  const staffOut = !sysLogin && by !== "" && !sysIn;
  if (staffOut) ev.push(`Beleg ohne Posteingangs-Barcode, angelegt von Mitarbeiter ${row.CREATE_BY}`);
  const dsys: "in" | "out" | null = sysIn || sysLogin ? "in" : staffOut ? "out" : null;

  if (dsys && hdr && dsys === hdr) return { direction: dsys, status: "verifiziert", basis: `Datasec-Merkmal und Mail-Header stimmen überein`, evidence: ev };
  if (dsys === "in" && !hdr) return { direction: "in", status: "verifiziert", basis: "Posteingangs-Barcode bzw. Import-Login (Datasec-Systemmerkmal)", evidence: ev };
  if (dsys && hdr && dsys !== hdr) {
    // Header gewinnt bei Weiterleitungen durch Mitarbeiter (WG_/FW_ von eigener Adresse)
    return { direction: hdr, status: "abgeleitet", konfidenz: "mittel", basis: "Datasec-Merkmal und Header widersprechen sich; Header gewählt", evidence: ev };
  }
  if (hdr) return { direction: hdr, status: "abgeleitet", konfidenz: "hoch", basis: "nur Mail-Header (Absenderdomain)", evidence: ev };
  if (dsys === "out") return { direction: "out", status: "abgeleitet", konfidenz: "mittel", basis: "nur Ersteller = Mitarbeiter-Login, kein Header lesbar", evidence: ev };
  return { direction: "unknown", status: "unbekannt", basis: "Richtung nicht bestimmbar", evidence: ev };
}

// ───────────────────────── Datenqualität ─────────────────────────

export function tally(items: Array<{ status: Status; konfidenz?: Konfidenz }>): Record<string, number> {
  const t: Record<string, number> = { verifiziert: 0, abgeleitet_hoch: 0, abgeleitet_mittel: 0, abgeleitet_niedrig: 0, unbekannt: 0 };
  for (const i of items) {
    if (i.status === "verifiziert") t.verifiziert++;
    else if (i.status === "abgeleitet") t[`abgeleitet_${i.konfidenz ?? "niedrig"}`]++;
    else t.unbekannt++;
  }
  return t;
}
