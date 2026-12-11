import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { attributeStates, buildPostkorbHistory, classifyMailDirection, parseHeaderDateLocal, tally, type DocLite, type NoteLite, type WatchEvent } from "../src/ticket-derive.js";

const OWN = /@(prohausplus\.de|grundundgruen\.de)/i;
const note = (at: string, login: string, postkorb: string, own = true): NoteLite => ({ at, login, author: login.toUpperCase(), postkorb, origin: own ? "T-1" : "T-2", own, id: at });
const hist = (at: string, end: string | null, state: string, action = "Statuswechsel") => ({ at, end, state, stateText: state, action });
const doc = (o: Partial<DocLite>): DocLite => ({ at: "", sentAt: null, login: "", updateBy: "", direction: "unknown", isMail: false, betreff: "", ticketLogin: null, documentType: "TICKETANLAGEN", ...o });
const names = (l?: string | null) => (l ? l.toUpperCase() : null);

describe("Datums-/Header-Parser", () => {
  it("deutsch, ISO, RFC2822 (nach Berlin)", () => {
    assert.equal(parseHeaderDateLocal("11.11.2026 15:30:51"), "2026-11-11 15:30:51");
    assert.equal(parseHeaderDateLocal("Wed, 11 Nov 2026 15:46:49 +0100"), "2026-11-11 15:46:49");
    assert.equal(parseHeaderDateLocal("Wed, 11 Nov 2026 14:46:49 +0000"), "2026-11-11 15:46:49");
    assert.equal(parseHeaderDateLocal("kaputt"), null);
  });
});

describe("Mail-Richtung (Beleg-Stapel)", () => {
  it("Barcode + Header einig → verifiziert", () => {
    const r = classifyMailDirection({ CREATE_BY: "0032swinkelmann", EINGANGSKANAL: "EMAIL", BARCODE: "RSP20261110EMAIL0054", BETREFF: "X" }, { from: "k@gmx.de", to: "service@prohausplus.de" }, OWN);
    assert.equal(r.direction, "in");
    assert.equal(r.status, "verifiziert");
  });
  it("Import-Login ohne Header → verifiziert in", () => {
    assert.equal(classifyMailDirection({ CREATE_BY: "0032mailcold", BARCODE: "P20261111MAIL00000299", BETREFF: "AW_ X" }, {}, OWN).status, "verifiziert");
  });
  it("Mitarbeiter ohne Barcode + eigener Absender → verifiziert out", () => {
    const r = classifyMailDirection({ CREATE_BY: "0032hheinrich", EINGANGSKANAL: "EMAIL", BARCODE: "", BETREFF: "WG_ X" }, { from: "service@prohausplus.de", to: "info@verein.de" }, OWN);
    assert.equal(r.direction, "out");
    assert.equal(r.status, "verifiziert");
  });
  it("nur Ersteller → abgeleitet mittel; kein Mail → unbekannt", () => {
    const r = classifyMailDirection({ CREATE_BY: "0032hh", EINGANGSKANAL: "EMAIL", BETREFF: "AW_ X" }, {}, OWN);
    assert.deepEqual([r.direction, r.status, r.konfidenz], ["out", "abgeleitet", "mittel"]);
    assert.equal(classifyMailDirection({ CREATE_BY: "0032hh", BETREFF: "Foto.jpg" }, {}, OWN).direction, "unknown");
  });
});

describe("Status-Akteure", () => {
  const ticket = { create_by: "0032creator", create_on: "2026-11-11 11:36:06", update_by: "0032last", update_on: "2026-12-04 10:18:26" };
  const rows = [
    hist("2026-11-11 11:36:05", "2026-11-11 15:25:11", "OPEN", "Ticket erstellt"),
    hist("2026-11-11 15:25:11", "2026-11-11 15:30:51", "IN_WORK"),
    hist("2026-11-11 15:34:19", "2026-11-11 15:49:46", "CLOSED", "Ticket abschließen"),
    hist("2026-11-11 15:49:46", "2026-11-12 06:48:15", "MAIL_IN", "Antwort auf das Ticket per E-Mail eingegangen"),
    hist("2026-11-20 09:00:00", "2026-11-21 09:00:00", "IN_WORK"),
    hist("2026-12-04 10:18:24", null, "CLOSED", "Ticket abschließen"),
  ];
  const notes = [note("2026-11-11 15:34:19", "0032hheinrich", "KPM"), note("2026-12-04 10:18:24", "0032hheinrich", "KPM")];
  const docs = [doc({ at: "2026-11-11 15:31:01", sentAt: "2026-11-11 15:30:51", login: "0032hheinrich", direction: "out", isMail: true }), doc({ at: "2026-11-11 15:49:45", login: "0032mailcold", direction: "in", isMail: true })];
  const a = attributeStates(rows, { ticket, notes, docs, watch: [], nameFor: names });
  it("erste Zeile: create_by verifiziert", () => assert.deepEqual([a[0].status, a[0].login], ["verifiziert", "0032creator"]));
  it("Fenster: nächste Mail im Statusfenster → mittel, Ende durch Mail", () => {
    assert.deepEqual([a[1].status, a[1].konfidenz, a[1].login], ["abgeleitet", "mittel", "0032hheinrich"]);
    assert.equal(a[1].endedBy?.login, "0032hheinrich");
  });
  it("Notiz zur selben Sekunde → hoch", () => assert.deepEqual([a[2].konfidenz, a[2].login], ["hoch", "0032hheinrich"]));
  it("Mail-Eingang → System", () => assert.match(a[3].actor ?? "", /System/));
  it("ohne Spur → unbekannt", () => assert.equal(a[4].status, "unbekannt"));
  it("letzte Zeile: update_by passt zeitlich → verifiziert", () => assert.deepEqual([a[5].status, a[5].login], ["verifiziert", "0032last"]));
  it("Mitschreiber-Ereignis schlägt alles", () => {
    const w: WatchEvent = { type: "state", t: "x", ticketid: "1", state: "IN_WORK", start: "2026-11-20 09:00:01", actor: "0032watcher", actorBasis: "Mitschreiber" };
    const b = attributeStates(rows, { ticket, notes, docs, watch: [w], nameFor: names });
    assert.deepEqual([b[4].status, b[4].login], ["verifiziert", "0032watcher"]);
  });
  it("tally", () => assert.deepEqual(tally(a), { verifiziert: 2, abgeleitet_hoch: 2, abgeleitet_mittel: 1, abgeleitet_niedrig: 0, unbekannt: 1 }));
});

describe("Postkorb-Historie", () => {
  const hs = [hist("2026-12-01 10:00:00", "2026-12-01 10:00:01", "FORWARD", "Weiterleiten")];
  const attr = attributeStates(hs, { ticket: {}, notes: [note("2026-12-01 10:00:00", "0032a", "A")], docs: [], watch: [], nameFor: names });
  it("Notizen verknüpfter Tickets zählen nicht; Wechsel mit genau einer Weiterleitung → mittel", () => {
    const h = buildPostkorbHistory({
      ticket: { postkorb: "B", update_on: "2026-12-02 08:00:00" },
      notes: [note("2026-11-30 09:00:00", "0032a", "A"), note("2026-11-30 12:00:00", "0032z", "Clearing", false)],
      docs: [],
      hist: hs,
      histAttr: attr,
      watch: [],
    });
    assert.deepEqual(h.segmente.map((s) => s.postkorb), ["A", "B"]);
    assert.equal(h.wechsel.length, 1);
    assert.deepEqual([h.wechsel[0].status, h.wechsel[0].konfidenz, h.wechsel[0].vermutlichUm], ["abgeleitet", "mittel", "2026-12-01 10:00:00"]);
  });
  it("TICKETARCHIV.TICKET_LOGIN und Mitschreiber liefern verifizierte Punkte/Wechsel", () => {
    const w: WatchEvent[] = [{ type: "change", t: "2026-12-02 08:05:00", ticketid: "1", field: "postkorb", from: "B", to: "C", window: ["2026-12-02 07:55:00", "2026-12-02 08:02:11"], update_on: "2026-12-02 08:02:11", update_by: "0032b" }];
    const h = buildPostkorbHistory({
      ticket: { postkorb: "C", update_on: "2026-12-02 08:02:11" },
      notes: [],
      docs: [doc({ at: "2026-12-01 09:00:00", ticketLogin: "B" })],
      hist: [],
      histAttr: [],
      watch: w,
    });
    assert.deepEqual(h.segmente.map((s) => s.postkorb), ["B", "C"]);
    assert.equal(h.wechsel[0].status, "verifiziert");
    assert.equal(h.wechsel[0].akteur, "0032b");
  });
});

describe("Gleichzeitige Statuszeilen", () => {
  it("Zeile ohne eigene Spur übernimmt Akteur der Zeile derselben Sekunde; Aktion kurz nach Start → niedrig", () => {
    const rows = [hist("2026-11-23 13:38:04", "2026-11-23 13:38:04", "REOPEN_LINKED", "Wieder geöffnet durch Verknüpfung"), hist("2026-11-23 13:38:04", "2026-11-23 13:38:47", "IN_WORK", "Freies Ticket verknüpft"), hist("2026-11-23 13:37:59", "2026-11-23 13:38:04", "CLOSED", "Freies Ticket verknüpft")];
    const n = [note("2026-11-23 13:38:30", "0032hh", "KPM")];
    const a = attributeStates(rows, { ticket: {}, notes: n, docs: [], watch: [], nameFor: names });
    assert.equal(a[1].login, "0032hh"); // im Fenster (mittel)
    assert.equal(a[0].login, "0032hh"); // übernommen
    assert.match(a[0].basis, /gleichzeitige Statuszeile/);
    assert.equal(a[2].login, "0032hh"); // ≤ 2 min danach, niedrig
    assert.equal(a[2].konfidenz, "niedrig");
  });
});
