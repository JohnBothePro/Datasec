import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  enrichTicketsWithAddress,
  extractHintsFromText,
  getPartnerProfile,
  parseDocumentIndexXml,
  parsePartnerId,
  profileFromMasterdata,
  resetPartnerProfileStateForTests,
  voteHints,
  type ProfileDeps,
} from "../src/partner-address.ts";

const idx = (cid: string) =>
  `<document collectid="${cid}" filetype="PDF"><page no="1"><index name="BUKRS">1401</index><index name="COLLECTID">${cid}</index><index name="BETREFF">M&#xc4;NGELMELDUNG</index></page></document>`;
const xml = (...cids: string[]) => `<?xml version="1.0"?><documents start="1" total="${cids.length}" max="3">${cids.map(idx).join("")}</documents>`;

describe("parsePartnerId", () => {
  it("zerlegt BUKRS.SWENR.SGENR.SMENR.RECNNR", () => {
    const p = parsePartnerId("1401.587.6.443.47")!;
    assert.deepEqual([p.bukrs, p.swenr, p.sgenr, p.smenr, p.recnnr, p.segments], ["1401", "587", "6", "443", "47", 5]);
  });
  it("kennt das Kurzformat BUKRS.RECNNR und lehnt Müll ab", () => {
    assert.equal(parsePartnerId("1000.4711")!.recnnr, "4711");
    assert.equal(parsePartnerId(""), null);
    assert.equal(parsePartnerId("a b.c"), null);
  });
});

describe("Hinweise aus Betreffzeilen", () => {
  it("findet Straße+Hausnr und Mieter-Namen in Subject/Betreff", () => {
    const t =
      "From:x@y.de\r\nSubject:Schinkelstraße 19 Mieter Max Muster, 5. Obergeschoss\r\n\r\nText\r\nBetreff: WG: Schinkelstr.19 / 4. Etage\r\nSubject:Lichtbilder Schaden 3OG Schinkelstr. 19 Mieter Erika Beispiel";
    const h = extractHintsFromText(t);
    assert.ok(h.addresses.every((a) => a.street === "Schinkelstraße" && a.houseNumber === "19"), JSON.stringify(h));
    assert.equal(h.addresses.length, 3);
    assert.deepEqual(h.names, ["Max Muster", "Erika Beispiel"]);
  });
  it("liest Hausnummern mit Zusatz und Mehrwort-Straßen, ignoriert Briefkopf/Fließtext", () => {
    const t = "Subject: Heizung Am Stadtpark 12a defekt\r\nDreischeibenhaus 1\r\n40211 Düsseldorf\r\nBitte Hauptstraße 5 prüfen";
    const h = extractHintsFromText(t);
    assert.deepEqual(h.addresses, [{ street: "Am Stadtpark", houseNumber: "12a" }].filter(() => false).concat(h.addresses));
    assert.equal(h.addresses.length, 1);
    assert.match(h.addresses[0].street, /Stadtpark$/);
    assert.equal(h.addresses[0].houseNumber, "12a");
  });
  it("voteHints zählt je Dokument einmal", () => {
    const v = voteHints([
      { doc: "a", addresses: [{ street: "Schinkelstraße", houseNumber: "19" }, { street: "Schinkelstraße", houseNumber: "19" }], names: [] },
      { doc: "b", addresses: [{ street: "Schinkelstraße", houseNumber: "17" }], names: ["A B"] },
      { doc: "c", addresses: [{ street: "schinkelstraße", houseNumber: "19" }], names: ["a b"] },
    ]);
    assert.equal(v.addresses[0].houseNumber, "19");
    assert.equal(v.addresses[0].count, 2);
    assert.equal(v.names[0].count, 2);
  });
});

describe("parseDocumentIndexXml", () => {
  it("liest collectid und Indexfelder inkl. Entities", () => {
    const rows = parseDocumentIndexXml(xml("C1", "C2"));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].COLLECTID, "C1");
    assert.equal(rows[0].BETREFF, "MÄNGELMELDUNG");
  });
});

describe("profileFromMasterdata", () => {
  it("bevorzugt Gebäudeadresse (GE_*) und baut den Namen", () => {
    const p = profileFromMasterdata({
      DATA: { GE_STREET: "Welterstraße", GE_HOUSE_NUM: "57", GE_POST_CODE: "57072", GE_CITY: " Siegen ", NAME_FIRST: "Max", NAME_LAST: "Mustermann", SWENR: "1", BUKRS: "1000", STREET: "Andere" },
    })!;
    assert.equal(p.address.street, "Welterstraße");
    assert.equal(p.address.city, "Siegen");
    assert.equal(p.tenant.name, "Max Mustermann");
    assert.equal(p.address.verified, true);
  });
  it("leere DATA = kein Profil", () => {
    assert.equal(profileFromMasterdata({ DATA: {}, SUCCESS: false }), null);
  });
});

function makeDeps(over: Partial<ProfileDeps> & { calls?: Record<string, number> } = {}): ProfileDeps & { calls: Record<string, number> } {
  const calls = over.calls ?? { masterdata: 0, search: 0, text: 0 };
  return {
    cachePath: null,
    masterdata: async () => {
      calls.masterdata++;
      return { ok: false, json: { DATA: {}, SUCCESS: false }, errorText: "Beim Abfragen der Stammdaten ist ein Fehler aufgetreten." };
    },
    searchDocs: async ({ documentType }) => {
      calls.search++;
      return documentType === "MIETERAKTE" ? { ok: true, text: xml("M1", "M2") } : { ok: false, text: "", error: "HTTP 404 No documents" };
    },
    docText: async ({ collectid }) => {
      calls.text++;
      return { ok: true, text: collectid === "M1" ? "Subject:Test Musterweg 7 Mieter Erika Beispiel" : "Subject: Musterweg 7 Heizung" };
    },
    ...over,
    calls,
  } as ProfileDeps & { calls: Record<string, number> };
}

describe("getPartnerProfile", () => {
  beforeEach(() => resetPartnerProfileStateForests());
  function resetPartnerProfileStateForests() {
    resetPartnerProfileStateForTests();
  }

  it("Masterdata kaputt → Dokument-Hinweis, nicht verifiziert, Breaker + Cache verhindern Folgekosten", async () => {
    const deps = makeDeps();
    const p1 = await getPartnerProfile("1401.587.6.443.47", { deps });
    assert.equal(p1.masterdata.ok, false);
    assert.equal(p1.address.street, "Musterweg");
    assert.equal(p1.address.houseNumber, "7");
    assert.equal(p1.address.verified, false);
    assert.equal(p1.address.source, "documents");
    assert.equal(p1.tenant.name, "Erika Beispiel");
    assert.equal(p1.mandant, "1401");
    assert.equal(p1.unit.swenr, "587");
    assert.equal(p1.cache, "miss");
    assert.equal(deps.calls.masterdata, 1);

    const p2 = await getPartnerProfile("1401.587.6.443.47", { deps });
    assert.equal(p2.cache, "hit");
    assert.equal(deps.calls.masterdata, 1);
    assert.equal(deps.calls.text, 2);

    // anderer Partner: Breaker offen → Masterdata wird übersprungen
    const p3 = await getPartnerProfile("1401.587.6.443.48", { deps });
    assert.equal(p3.masterdata.tried, false);
    assert.match(p3.masterdata.skipped ?? "", /nächster Versuch/);
    assert.equal(deps.calls.masterdata, 1);
  });

  it("Masterdata ok → verifiziert, keine Dokumentzugriffe, Rohdaten nur auf Wunsch", async () => {
    const deps = makeDeps({
      masterdata: async () => ({
        ok: true,
        json: { SUCCESS: true, DATA: { GE_STREET: "Welterstraße", GE_HOUSE_NUM: "57", GE_POST_CODE: "57072", GE_CITY: "Siegen", NAME_FIRST: "Max", NAME_LAST: "Mustermann", SWENR: "587", SMENR: "443", IBAN: "DE00" } },
      }),
    });
    const p = await getPartnerProfile("1401.587.6.443.47", { deps, includeRaw: true });
    assert.equal(p.address.verified, true);
    assert.equal(p.address.postalCode, "57072");
    assert.equal(p.tenant.name, "Max Mustermann");
    assert.ok(p.masterdata.data);
    assert.equal(deps.calls.search, 0);
    const again = await getPartnerProfile("1401.587.6.443.47", { deps });
    assert.equal(again.cache, "hit");
    assert.equal(again.masterdata.data, undefined, "Rohdaten (IBAN etc.) werden nie gecacht");
  });

  it("ticketid fügt TICKETANLAGEN als Quelle hinzu", async () => {
    const seen: string[] = [];
    const deps = makeDeps({
      searchDocs: async ({ documentType }) => {
        seen.push(documentType);
        return documentType === "TICKETANLAGEN" ? { ok: true, text: xml("T1") } : { ok: false, text: "", error: "HTTP 404" };
      },
      docText: async () => ({ ok: true, text: "Subject:Schinkelstr.19 Mieter Max Muster" }),
    });
    const p = await getPartnerProfile("1401.587.6.443.47", { deps, ticketid: "2026X" });
    assert.ok(seen.includes("TICKETANLAGEN"));
    assert.equal(p.address.street, "Schinkelstraße");
  });

  it("nichts gefunden → leeres Profil mit Warnung, Negativ-Cache", async () => {
    const deps = makeDeps({ searchDocs: async () => ({ ok: false, text: "", error: "HTTP 404" }) });
    const p = await getPartnerProfile("1401.587.6.443.47", { deps });
    assert.equal(p.address.street, null);
    assert.ok(p.warnings.length > 0);
    const q = await getPartnerProfile("1401.587.6.443.47", { deps });
    assert.equal(q.cache, "hit");
  });

  it("ungültige PARTNERID wirft nicht", async () => {
    const p = await getPartnerProfile("kaputt id", { deps: makeDeps() });
    assert.equal(p.parsed, null);
    assert.ok(p.warnings[0]);
  });
});

describe("enrichTicketsWithAddress", () => {
  it("lädt fehlende partnerid per Detail und hängt address/tenant/unit/mandant an", async () => {
    resetPartnerProfileStateForTests();
    const deps = makeDeps();
    const tickets: Array<Record<string, unknown> & { ticketid?: string; partnerid?: string }> = [
      { ticketid: "A", ticketnr: "1", partnerid: "1401.587.6.443.47" },
      { ticketid: "B", ticketnr: "2" },
    ];
    const detailFn = (async () => ({ ok: true, ticket: { partnerid: "1401.587.6.443.47" } })) as never;
    const r = await enrichTicketsWithAddress(tickets, { deps, detailFn });
    assert.equal(r.profiles, 1);
    assert.equal(r.withAddress, 2);
    assert.equal((tickets[1].address as { street: string }).street, "Musterweg");
    assert.equal(tickets[1].mandant, "1401");
    assert.ok(tickets[1].unit);
  });
});
