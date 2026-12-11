import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  batchFilters,
  classifyDirection,
  exportTicket,
  exportTickets,
  hasBankData,
  normTime,
  parseMailHeaders,
  processComments,
  redactBank,
  timeFromCollectid,
  type ExportDeps,
} from "../src/ticket-export.ts";

const idx = (cid: string, by: string, betreff: string, att = "0") =>
  `<document collectid="${cid}" filetype="PDF"><page no="1"><index name="BETREFF">${betreff}</index><index name="COLLECTID">${cid}</index><index name="CREATE_BY">${by}</index><index name="CREATE_ON">2026-11-19</index><index name="EINGANGSKANAL">EMAIL</index><index name="ATTACHMENTCOUNT">${att}</index><index name="TICKETID">T1</index></page></document>`;

function deps(over: Partial<ExportDeps> = {}, calls: Record<string, number> = {}): Partial<ExportDeps> {
  const inc = (k: string) => (calls[k] = (calls[k] ?? 0) + 1);
  return {
    ticketByNr: async () => ({
      ok: true,
      ticket: { ticketid: "T1", ticketnr: "32-261119-00001", subject: "Heizung defekt", keyword: "Heizungsausfall", category: "M&#xe4;ngel", state: "Geschlossen", channel: "EMAIL", create_on: "2026-11-19 08:00:00", update_on: "2026-11-20 10:00:00", partnerid: "1305.1.2.3.4", ticketmailbox: "KPM M&#xe4;ngel", create_by: "0032webk" },
    }),
    ticketDetail: async (id) => ({ ok: true, ticket: { ticketid: id, ticketnr: `NR-${id}`, subject: "s", keyword: "k", category: "Mängel", state: "Geschlossen", create_on: "2026-11-19 08:00:00", update_on: "2026-11-20 10:00:00" } }),
    notes: async () => ({
      ok: true,
      json: {
        SUCCESS: true,
        ANOTES: [
          { CREATE_BY: "0032ms", CREATE_ON: "20.11.2026 09:00:00", NAME_RAW: "Max Sachbearbeiter", NOTE: "Handwerker Firma X beauftragt", NOTEID: "N2", TICKETGROUP: "KPM M&#xE4;ngel", CATEGORY: "" },
          { CREATE_BY: "0032ms", CREATE_ON: "19.11.2026 08:30:00", NAME_RAW: "Max Sachbearbeiter", NOTE: "Rückzahlung an IBAN DE89 3704 0044 0532 0130 00", NOTEID: "N1", TICKETGROUP: "KPM Allgemein", CATEGORY: "" },
        ],
      },
    }),
    chat: async () => ({ ok: false, json: { SUCCESS: false, ERRORTEXT: "kein Chat" }, errorText: "kein Chat" }),
    stateHist: async (from, to) => {
      inc("hist");
      if (from === "2026-11-19 00:00:00" && to === "2026-11-19 23:59:59") return { ok: true, json: { SUCCESS: true, DATA: { ROWCOUNT: "10000", ROWS: [] } } };
      const inWin = from <= "2026-11-19 12:10:00" && to >= "2026-11-19 12:10:00";
      const rows = from.startsWith("2026-11-19")
        ? inWin ? [{ TICKETID: "T1 ", ACTION: "Wiedervorlage ", STATE: "REMINDER ", STATE_TEXT: "Wiedervorlage ", STATE_START: "2026-11-19 12:10:00.0 ", STATE_END: " " }] : []
        : from.startsWith("2026-11-20")
          ? [
              { TICKETID: "T1 ", ACTION: "Ticket abschlie&#xDF;en ", STATE: "CLOSED ", STATE_TEXT: "Geschlossen ", STATE_START: "2026-11-20 10:00:00.0 ", STATE_END: " " },
              { TICKETID: "OTHER", ACTION: "x", STATE: "OPEN", STATE_TEXT: "Offen", STATE_START: "2026-11-20 09:00:00.0", STATE_END: "" },
            ]
          : [];
      return { ok: true, json: { SUCCESS: true, DATA: { ROWCOUNT: String(rows.length), ROWS: rows } } };
    },
    links: async () => ({ ok: true, json: { SUCCESS: true, DATA: { ROWS: [{ TICKETID: "T9" }] } } }),
    processFields: async () => ({ ok: true, json: { SUCCESS: true, DATA: [{ LABEL: "Bemerkung", VALUE: "Termin mit Mieter 21.11." }, { LABEL: "Betrag", VALUE: "12" }] } }),
    searchDocs: async ({ documentType, field }) => {
      if (documentType === "TICKETANLAGEN") return { ok: true, httpStatus: 200, text: `<documents total="2">${idx("202611190800000032WEBK1", "0032webk", "HEIZUNG DEFEKT", "1")}${idx("202611190900000032MS2", "0032ms", "AW_ HEIZUNG DEFEKT")}</documents>` };
      if (documentType === "ATTACHMENTS" && field === "ORIG_COLLECTID") return { ok: true, httpStatus: 200, text: `<documents><document collectid="A1"><page><index name="COLLECTID">A1</index><index name="FILENAME">foto.jpg</index></page></document></documents>` };
      return { ok: false, httpStatus: 404, text: "No documents were found." };
    },
    fetchDoc: async ({ collectid }) => ({ ok: true, bytes: Buffer.from(collectid === "A1" ? "JPEGDATA" : `%PDF-1.4 ${collectid}`), contentType: collectid === "A1" ? "image/jpeg" : "application/pdf" }),
    pdfText: async (buf) => ({ text: buf.toString().includes("WEBK") ? "Von: mieter@example.org\nAn: service@example.com\nBetreff: Heizung defekt\n\nDie Heizung ist kalt." : "Von: sb@example.com\nAn: mieter@example.org\n\nWir beauftragen den Handwerker.", note: "ok" }),
    profile: async () => null,
    now: () => new Date("2026-12-06T12:00:00Z"),
    histCacheDir: null,
    ...over,
  };
}

describe("Helfer", () => {
  it("normTime/timeFromCollectid", () => {
    assert.equal(normTime("03.12.2026 11:18:08"), "2026-12-03 11:18:08");
    assert.equal(normTime("2026-11-23 12:44:00.0 "), "2026-11-23 12:44:00");
    assert.equal(timeFromCollectid("202612041439330032APIJOHN952"), "2026-12-04 14:39:33");
  });
  it("Bankdaten erkennen und schwärzen", () => {
    assert.ok(hasBankData("IBAN: DE89 3704 0044 0532 0130 00"));
    assert.ok(!redactBank("an DE89370400440532013000 bitte").includes("DE8937"));
    assert.ok(!hasBankData("Ticket 32-261119-00474"));
  });
  it("Mailkopf + Richtung", () => {
    const h = parseMailHeaders("Von: a@b.de\nAn: c@d.de\nBetreff: Test\n\nText");
    assert.equal(h.from, "a@b.de");
    assert.equal(classifyDirection({ CREATE_BY: "0032mailcold", EINGANGSKANAL: "" , BETREFF: "RE_ X", BARCODE: "P2026MAIL1" }, {}).direction, "in");
    assert.equal(classifyDirection({ CREATE_BY: "0032apijohn", EINGANGSKANAL: "EMAIL", BETREFF: "AW_ X" }, {}).direction, "out");
    assert.equal(classifyDirection({ CREATE_BY: "0032hh", EINGANGSKANAL: "EMAIL", BETREFF: "WG_ AW_ X" }, {}).direction, "out"); // Echtdaten: WG_ von Mitarbeiter war ausgehende Weiterleitung
  });
  it("Prozessfeld-Kommentare", () => {
    assert.deepEqual(processComments({ DATA: [{ LABEL: "Kommentar", VALUE: "ok" }, { LABEL: "Betrag", VALUE: "1" }] }), [{ field: "Kommentar", value: "ok" }]);
  });
  it("Batch-Filter: Default CLOSED, Mandant-Prefix, Datum bis Tagesende", () => {
    const f = batchFilters({ keyword: "Mängel*", mandant: "1305", createdTo: "2026-11-30" });
    assert.deepEqual(f.map((x) => `${x.field}${x.op}${x.val}`), ["S.STATE=CLOSED", "KEYWORD likeMängel*".replace(" ", ""), "CREATE_ON<=2026-11-30 23:59:59", "PARTNERID like1305.*".replace(" ", "")]);
  });
});

describe("exportTicket", () => {
  it("schreibt ticket.json, timeline.md, anlagen; Kommentare chronologisch, Bankdaten nur roh", async () => {
    const out = mkdtempSync(join(tmpdir(), "exp-"));
    const calls: Record<string, number> = {};
    const r = await exportTicket({ ticketnr: "32-261119-00001", outDir: out, deps: deps({}, calls) });
    assert.ok(r.ok, r.error);
    const d = r.data!;
    assert.ok(existsSync(join(r.dir!, "ticket.json")));
    const md = readFileSync(join(r.dir!, "timeline.md"), "utf8");
    // Kommentare: Notizen + Prozessfeld, mit Verfasser/Datum
    const notes = d.comments.filter((c) => c.source === "getTicketNotes");
    assert.deepEqual(notes.map((c) => c.at), ["2026-11-19 08:30:00", "2026-11-20 09:00:00"]);
    assert.equal(notes[1].author, "Max Sachbearbeiter");
    assert.equal(notes[1].postkorb, "KPM Mängel");
    assert.ok(d.comments.some((c) => c.type === "prozessfeld" && c.text.includes("Termin")));
    // Statushistorie: nur T1, 10000er-Deckel → Fenster gesplittet
    assert.equal(d.stateHistory.length, d.stateHistory.filter((h) => h.state).length);
    assert.ok(d.stateHistory.some((h) => h.state === "CLOSED"));
    assert.ok(d.stateHistory.every((h) => h.action !== "x"));
    assert.ok(calls.hist > 2);
    // Mails
    assert.equal(d.summary.zaehler && (d.summary.zaehler as Record<string, number>).mailsEin, 1);
    assert.equal((d.summary.zaehler as Record<string, number>).mailsAus, 1);
    assert.equal(d.attachments[0].mailAttachments[0].filename, "foto.jpg");
    assert.ok(existsSync(join(r.dir!, d.attachments[0].file!)));
    assert.ok(existsSync(join(r.dir!, d.attachments[0].textFile!)));
    // Timeline-Reihenfolge: angelegt < Mail-Eingang < Notiz < … < geschlossen
    const kinds = d.timeline.filter((e) => e.at).map((e) => e.kind);
    assert.equal(kinds[0], "created");
    assert.equal(kinds[kinds.length - 1], "closed");
    assert.ok(md.indexOf("Handwerker Firma X beauftragt") > md.indexOf("Die Heizung ist kalt"));
    // Bankdaten
    assert.equal(d.containsBankData, true);
    assert.ok(!md.includes("DE89 3704"), "timeline.md ohne IBAN");
    assert.ok(!JSON.stringify(d.summary).includes("DE89 3704"));
    assert.equal(d.summary.dauer, "26 h");
    assert.equal(d.links[0].ticketid, "T9"); assert.equal(d.links[0].ticketnr, "NR-T9"); assert.equal(d.links[0].notes, 0); assert.ok(!d.comments.some((c) => c.type === "notiz:verknuepft:NR-T9"));
    assert.ok(d.gaps.some((g) => /Chat/.test(g)));
  });

  it("Statushistorie: Tages-Cache wird für vergangene Tage genutzt", async () => {
    const out = mkdtempSync(join(tmpdir(), "exp-"));
    const cache = mkdtempSync(join(tmpdir(), "hist-"));
    const c1: Record<string, number> = {};
    await exportTicket({ ticketnr: "x", outDir: out, deps: deps({ histCacheDir: cache }, c1) });
    const c2: Record<string, number> = {};
    const r2 = await exportTicket({ ticketnr: "x", outDir: out, deps: deps({ histCacheDir: cache }, c2) });
    assert.equal(c2.hist ?? 0, 0);
    assert.equal(r2.data!.timings.history_days_cached, 2);
  });
});

describe("exportTickets", () => {
  it("Batch: Kategorie clientseitig, Sperre überspringt, index.csv mit Bankdaten-Spalte", async () => {
    const out = mkdtempSync(join(tmpdir(), "batch-"));
    const r = await exportTickets({
      filter: { category: "mängel" },
      outDir: out,
      batchName: "b1",
      search: (async () => ({
        ok: true, httpStatus: 200, start: 1, max: 100, total: 3,
        tickets: [
          { ticketid: "T1", ticketnr: "A", category: "M&#xe4;ngel", postkorb: "KPM" },
          { ticketid: "T2", ticketnr: "B", category: "Miete", postkorb: "KPM" },
          { ticketid: "T3", ticketnr: "C", category: "Mängel", postkorb: "GESPERRT" },
        ],
      })) as never,
      skip: (t) => t.postkorb === "GESPERRT",
      deps: deps(),
    });
    assert.ok(r.ok);
    assert.equal(r.exported, 1);
    assert.equal(r.skipped, 1);
    const csv = readFileSync(r.indexFile, "utf8");
    assert.match(csv, /bankdaten_in_rohanlagen/);
    assert.match(csv, /;JA;/);
  });
});

import { classifyDirection as cd2 } from "../src/ticket-export.js";
import { test as t2 } from "node:test";
import assert2 from "node:assert/strict";
t2("Mail-Richtung: Header schlägt Ersteller-Login", () => {
  assert2.equal(cd2({ CREATE_BY: "0032swinkelmann", EINGANGSKANAL: "EMAIL", BETREFF: "X" }, { from: '"K" <k@gmx.de>', to: "service@prohausplus.de" }).direction, "in");
  assert2.equal(cd2({ CREATE_BY: "0032hheinrich", EINGANGSKANAL: "EMAIL", BETREFF: "WG_ X" }, { from: "service@prohausplus.de", to: "info@mieterverein.de" }).direction, "out");
  assert2.equal(cd2({ CREATE_BY: "0032mailcold", EINGANGSKANAL: "EMAIL", BETREFF: "AW_ X" }, {}).direction, "in");
});
