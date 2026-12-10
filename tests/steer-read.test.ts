import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runWithAuth } from "../src/auth.ts";
import { session } from "../src/client.ts";
import type { DocRestResult } from "../src/documents.ts";
import { presentEnvelope } from "../src/helpers/envelope.ts";
import { classifyTicket } from "../src/helpers/steer-classify.ts";
import { extractCraftSignals, loadCraftsman } from "../src/helpers/steer-craftsman.ts";
import { loadDossier } from "../src/helpers/steer-dossier.ts";
import { buildInboxFilters, loadInbox } from "../src/helpers/steer-inbox.ts";
import { ATTACHMENT_BASE64_MAX_CHARS, loadAttachment } from "../src/helpers/steer-attachment.ts";
import type { TicketListResult, TicketSummary } from "../src/rest.ts";
import type { SoapResult } from "../src/soap.ts";

function soapOk(json: unknown, returnText: string | null = null): SoapResult {
  return { ok: true, httpStatus: 200, rawXml: "", json, returnText, success: true };
}

function list(tickets: TicketSummary[], start: number, max: number, total: number): TicketListResult {
  return { ok: true, httpStatus: 200, start, max, total, tickets };
}

async function withSession<T>(fn: () => Promise<T>): Promise<T> {
  const prev = session.env;
  try {
    return await fn();
  } finally {
    session.setEnv(prev);
  }
}

describe("steer classify", () => {
  it("keeps a filled postkorb as offen and does not treat it as forwarding", () => {
    const c = classifyTicket({
      state: "Offen",
      subject: "Frage zur Nebenkostenabrechnung",
      postkorb: "sachbearbeitung",
    });
    assert.equal(c.bucket, "offen");
  });

  it("closes only from the state, and keeps lawyer as a flag", () => {
    const c = classifyTicket({ state: "CLOSED", subject: "Anwalt schreibt" });
    assert.equal(c.bucket, "erledigt");
    assert.ok(c.flags.includes("anwalt"));
  });

  it("prefers lawyer over craftsman, craftsman over waiting", () => {
    const both = classifyTicket({ state: "Offen", subject: "Anwalt und Handwerker" });
    assert.equal(both.bucket, "anwalt");
    assert.ok(both.flags.includes("handwerkerauftrag"));
    const craft = classifyTicket({ state: "WAIT_EXTERNAL", subject: "Reparatur Heizung" });
    assert.equal(craft.bucket, "handwerkerauftrag");
    assert.ok(craft.flags.includes("rueckmeldung_ausstehend"));
  });

  it("maps waiting states and forwarding text", () => {
    assert.equal(classifyTicket({ state: "STATE_REMINDER", subject: "Heizung" }).bucket, "rueckmeldung_ausstehend");
    assert.equal(classifyTicket({ state: "Offen", subject: "Weiterleitung an Buchhaltung" }).bucket, "weiterleitung");
  });

  it("does not treat a bare Mangel as a craftsman order", () => {
    assert.equal(classifyTicket({ state: "Offen", subject: "Mängelanzeige Fenster" }).bucket, "offen");
  });
});

describe("datasec_h_inbox", () => {
  it("requires env and does not search", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await loadInbox({
        env: undefined,
        mandants: ["27"],
        deps: {
          searchTickets: async () => {
            called++;
            throw new Error("no search");
          },
        },
      });
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /env ist Pflicht/);
      assert.equal(called, 0);
    });
  });

  it("rejects a street keyword before any search", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await loadInbox({
        env: "test",
        mandants: ["27"],
        keyword: "Hauptstraße 5",
        deps: {
          searchTickets: async () => {
            called++;
            throw new Error("no search");
          },
        },
      });
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /HARD-NO/);
      assert.equal(called, 0);
      assert.equal(env.resolution.streetAsKeyword, false);
    });
  });

  it("uses PARTNERID prefix, delta-stops, classifies, and keeps steer fields when compacted", async () => {
    await withSession(async () => {
      const calls: Array<{ start?: number; filters?: Array<{ field: string; val: string }> }> = [];
      const all: TicketSummary[] = [
        {
          ticketnr: "N1",
          ticketid: "1",
          partnerid: "27.1.1",
          state: "Offen",
          subject: "Anwalt schreibt",
          create_on: "2026-12-10 09:00:00",
          update_on: "2026-12-10 09:00:00",
          create_by: "anna",
          CHANNEL: "EMAIL",
        },
        {
          ticketnr: "N2",
          ticketid: "2",
          partnerid: "27.2.1",
          state: "Offen",
          subject: "Nebenkosten",
          create_on: "2026-12-09 09:00:00",
          update_on: "2026-12-09 09:00:00",
          create_by: "ben",
        },
        {
          ticketnr: "OLD",
          ticketid: "3",
          partnerid: "27.3.1",
          state: "Offen",
          subject: "Alt",
          create_on: "2026-01-01 09:00:00",
          update_on: "2026-01-01 09:00:00",
        },
        {
          ticketnr: "FOREIGN",
          ticketid: "9",
          partnerid: "1401.1",
          state: "Offen",
          subject: "Fremd",
          create_on: "2026-12-10 08:00:00",
        },
      ];
      const env = await loadInbox({
        env: "test",
        mandants: ["27"],
        since: "2026-12-01",
        delta: "created",
        pageSize: 10,
        pages: 3,
        deps: {
          searchTickets: async (opts) => {
            calls.push(opts);
            return list(all, opts.start ?? 1, opts.max ?? 10, all.length);
          },
        },
      });
      assert.equal(env.ok, true);
      assert.equal(calls.length, 1);
      const filter = calls[0].filters?.find((f) => f.field === "PARTNERID");
      assert.equal(filter?.val, "27.*");
      assert.equal(calls[0].filters?.some((f) => /stra/i.test(f.val)), false);
      const presented = presentEnvelope(env);
      const data = presented.data as {
        items: Array<Record<string, unknown>>;
        paging: { complete: boolean };
        counts: { total: number; byBucket: Record<string, number> };
      };
      const nrs = data.items.map((i) => i.nr);
      assert.deepEqual(nrs, ["N1", "N2"]);
      assert.equal(data.items[0].channel, "mail");
      assert.equal(data.items[0].bucket, "anwalt");
      assert.equal(data.items[0].createdBy, "anna");
      assert.equal(data.items[0].mandant, "27");
      assert.equal(data.paging.complete, true);
      assert.equal(data.counts.byBucket.anwalt, 1);
      assert.equal(data.counts.byBucket.offen, 1);
      assert.match((presented.warnings ?? []).join(" "), /Kanal/);
      assert.equal(session.env, "test");
    });
  });

  it("stops paging once a descending created-page is entirely before since", async () => {
    await withSession(async () => {
      const all: TicketSummary[] = [
        { ticketnr: "A", ticketid: "1", partnerid: "27.1", state: "Offen", subject: "neu", create_on: "2026-12-10 10:00:00" },
        { ticketnr: "B", ticketid: "2", partnerid: "27.1", state: "Offen", subject: "neu", create_on: "2026-12-09 10:00:00" },
        { ticketnr: "C", ticketid: "3", partnerid: "27.1", state: "Offen", subject: "alt", create_on: "2026-01-02 10:00:00" },
        { ticketnr: "D", ticketid: "4", partnerid: "27.1", state: "Offen", subject: "alt", create_on: "2026-01-01 10:00:00" },
        { ticketnr: "E", ticketid: "5", partnerid: "27.1", state: "Offen", subject: "alt", create_on: "2025-12-01 10:00:00" },
        { ticketnr: "F", ticketid: "6", partnerid: "27.1", state: "Offen", subject: "alt", create_on: "2025-11-01 10:00:00" },
      ];
      let calls = 0;
      const env = await loadInbox({
        env: "test",
        mandants: ["27"],
        since: "2026-12-01",
        delta: "created",
        pageSize: 2,
        pages: 3,
        deps: {
          searchTickets: async (opts) => {
            calls++;
            const start = opts.start ?? 1;
            const max = opts.max ?? 2;
            return list(all.slice(start - 1, start - 1 + max), start, max, all.length);
          },
        },
      });
      assert.equal(calls, 2);
      const data = env.data as { items: Array<{ nr: string }>; paging: { complete: boolean } };
      assert.deepEqual(data.items.map((i) => i.nr), ["A", "B"]);
      assert.equal(data.paging.complete, true);
    });
  });

  it("pages with nextCursor until the mandant list is consumed", async () => {
    await withSession(async () => {
      const all: TicketSummary[] = [1, 2, 3, 4, 5].map((n) => ({
        ticketnr: `T${n}`,
        ticketid: String(n),
        partnerid: "600.1",
        state: "Offen",
        subject: `Sache ${n}`,
        create_on: `2026-12-0${n} 10:00:00`,
        update_on: `2026-12-0${n} 10:00:00`,
      }));
      const search = async (opts: { start?: number; max?: number }) => {
        const start = opts.start ?? 1;
        const max = opts.max ?? 10;
        return list(all.slice(start - 1, start - 1 + max), start, max, all.length);
      };
      const first = await loadInbox({
        env: "test",
        mandants: ["600"],
        pageSize: 2,
        pages: 1,
        deps: { searchTickets: search },
      });
      const page1 = first.data as { items: Array<{ nr: string }>; paging: { complete: boolean; nextCursor: Record<string, number> | null } };
      assert.equal(page1.paging.complete, false);
      assert.equal(page1.paging.nextCursor?.["600"], 3);
      assert.deepEqual(page1.items.map((i) => i.nr), ["T1", "T2"]);

      const second = await loadInbox({
        env: "test",
        mandants: ["600"],
        pageSize: 2,
        pages: 2,
        cursor: page1.paging.nextCursor ?? undefined,
        deps: { searchTickets: search },
      });
      const page2 = second.data as { items: Array<{ nr: string }>; paging: { complete: boolean } };
      assert.deepEqual(page2.items.map((i) => i.nr), ["T3", "T4", "T5"]);
      assert.equal(page2.paging.complete, true);
    });
  });

  it("keeps an old ticket that was updated inside the delta window", async () => {
    await withSession(async () => {
      const env = await loadInbox({
        env: "test",
        mandants: ["605"],
        since: "2026-12-10 08:00:00",
        delta: "activity",
        deps: {
          searchTickets: async () =>
            list(
              [
                {
                  ticketnr: "U1",
                  ticketid: "8",
                  partnerid: "605.9",
                  state: "Offen",
                  subject: "Update",
                  create_on: "2026-01-02 10:00:00",
                  update_on: "2026-12-10 09:30:00",
                  update_by: "john",
                },
              ],
              1,
              40,
              1
            ),
        },
      });
      const items = (env.data as { items: Array<Record<string, unknown>> }).items;
      assert.equal(items.length, 1);
      assert.equal(items[0].updatedBy, "john");
    });
  });

  it("joins history only for tickets on the page", async () => {
    await withSession(async () => {
      const env = await loadInbox({
        env: "test",
        mandants: ["27"],
        includeHistory: true,
        since: "2026-12-01",
        deps: {
          searchTickets: async () =>
            list(
              [
                {
                  ticketnr: "N1",
                  ticketid: "1",
                  partnerid: "27.1",
                  state: "Offen",
                  subject: "X",
                  create_on: "2026-12-10 09:00:00",
                },
              ],
              1,
              10,
              1
            ),
          getStateHistory: async () =>
            soapOk({
              DATA: [
                { TICKETID: "1", LOGIN: "anna", CHANGEDATE: "2026-12-10 11:00:00", OLDSTATE: "Offen", NEWSTATE: "WAIT_EXTERNAL" },
                { TICKETID: "99", LOGIN: "fremd", CHANGEDATE: "2026-12-10 11:00:00", NEWSTATE: "CLOSED" },
              ],
            }),
        },
      });
      const items = (env.data as { items: Array<{ history?: Array<{ by: string | null }> }> }).items;
      assert.equal(items[0].history?.length, 1);
      assert.equal(items[0].history?.[0].by, "anna");
      assert.equal(JSON.stringify(items).includes("fremd"), false);
    });
  });

  it("refuses prod when the key is test-only", async () => {
    await withSession(async () => {
      const env = await runWithAuth({ name: "t", role: "read", envs: ["test"] }, () =>
        loadInbox({
          env: "prod",
          mandants: ["27"],
          deps: { searchTickets: async () => { throw new Error("no"); } },
        })
      );
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /nicht freigegeben/);
    });
  });
});

describe("inbox filters", () => {
  it("never places a street into KEYWORD", () => {
    const filters = buildInboxFilters({ mandant: "900", keyword: "Heizung" });
    assert.equal(filters[0].val, "900.*");
    assert.equal(filters.find((f) => f.field === "KEYWORD")?.val, "Heizung");
    assert.equal(filters.some((f) => /strasse|straße/i.test(f.val)), false);
  });
});

describe("datasec_h_dossier", () => {
  it("returns notes, filtered history and attachment index without base64", async () => {
    await withSession(async () => {
      const docCalls: Array<Record<string, unknown>> = [];
      const env = await loadDossier({
        env: "test",
        ticketnr: "32-1",
        texts: true,
        deps: {
          getTicketByNr: async () => ({
            ok: true,
            ticket: {
              ticketnr: "32-1",
              ticketid: "TID",
              subject: "Reparatur",
              state: "Offen",
              partnerid: "27.5",
              create_on: "2026-12-01",
              create_by: "anna",
              update_by: "ben",
            },
          }),
          getNotes: async () => soapOk({ DATA: [{ NOTE: "Bitte Handwerker", CREATE_BY: "anna", CREATE_ON: "2026-12-01 08:00:00" }] }),
          getStateHistory: async () =>
            soapOk({
              DATA: [
                { TICKETID: "TID", LOGIN: "ben", NEWSTATE: "Offen", OLDSTATE: "Neu", CHANGEDATE: "2026-12-01 09:00:00" },
                { TICKETNR: "OTHER", LOGIN: "x", NEWSTATE: "CLOSED" },
              ],
            }),
          searchByDocumentType: async (opts) => {
            assert.equal(opts.documentType, "TICKETANLAGEN");
            assert.equal(opts.filters?.[0].field, "TICKETID");
            assert.equal(opts.filters?.[0].val, "TID");
            const body: DocRestResult = {
              ok: true,
              httpStatus: 200,
              contentType: "application/xml",
              text: `<items><item COLLECTID="C1" DATEINAME="brief.pdf"/></items>`,
              isBinary: false,
            };
            return body;
          },
          getDocument: async (opts) => {
            docCalls.push(opts as unknown as Record<string, unknown>);
            return {
              ok: true,
              httpStatus: 200,
              contentType: "application/pdf",
              text: "Sehr geehrte Damen und Herren",
              isBinary: false,
              textChars: 32,
              textEmpty: false,
              extractNote: "ok",
              base64: "SHOULD_NOT_LEAK",
            };
          },
        },
      });
      assert.equal(env.ok, true);
      const presented = presentEnvelope(env);
      const data = presented.data as {
        bucket: string;
        createdBy: string;
        updatedBy: string;
        notes: Array<{ by: string | null; text: string }>;
        history: Array<{ by: string | null }>;
        attachments: Array<{ indexValue: string }>;
        attachmentTexts: Array<{ text: string; base64?: string }>;
      };
      assert.equal(data.bucket, "handwerkerauftrag");
      assert.equal(data.createdBy, "anna");
      assert.equal(data.updatedBy, "ben");
      assert.equal(data.notes[0].text, "Bitte Handwerker");
      assert.equal(data.history.length, 1);
      assert.equal(data.history[0].by, "ben");
      assert.equal(data.attachments[0].indexValue, "C1");
      assert.equal(docCalls[0].format, "text");
      assert.equal(data.attachmentTexts[0].base64, undefined);
      assert.equal(JSON.stringify(presented).includes("SHOULD_NOT_LEAK"), false);
      assert.equal(JSON.stringify(presented).includes("TICKETARCHIV"), false);
    });
  });
});

describe("datasec_h_craftsman", () => {
  it("reads craftsman, deadline and escalation from notes and does not invent a deadline", async () => {
    await withSession(async () => {
      const notesFor = new Map<string, SoapResult>();
      notesFor.set(
        "H1",
        soapOk({
          DATA: [{ NOTE: "Firma: Meier GmbH\nFrist: 01.12.2026\nRückmeldung: kommt nächste Woche", CREATE_BY: "hw" }],
        })
      );
      const env = await loadCraftsman({
        env: "test",
        mandants: ["27"],
        pages: 1,
        pageSize: 20,
        now: new Date(Date.UTC(2026, 11, 10)),
        deps: {
          searchTickets: async () =>
            list(
              [
                {
                  ticketnr: "H1",
                  ticketid: "1",
                  partnerid: "27.1",
                  state: "Offen",
                  subject: "Handwerkerauftrag Bad",
                  create_on: "2026-11-01",
                  update_on: "2026-12-02",
                },
                {
                  ticketnr: "M1",
                  ticketid: "2",
                  partnerid: "27.2",
                  state: "Offen",
                  subject: "Mängelanzeige",
                  create_on: "2026-12-02",
                },
              ],
              1,
              20,
              2
            ),
          getNotes: async (nr) => notesFor.get(nr) ?? soapOk({ DATA: [] }),
        },
      });
      const orders = (env.data as { orders: Array<Record<string, unknown>>; total: number }).orders;
      assert.equal(orders.length, 1);
      assert.equal(orders[0].nr, "H1");
      assert.equal(orders[0].handwerker, "Meier GmbH");
      assert.equal(orders[0].frist, "01.12.2026");
      assert.equal(orders[0].overdue, true);
      assert.equal(orders[0].escalation, "eskalation");
      assert.equal((orders[0].rueckmeldungen as unknown[]).length, 1);
    });
  });

  it("does not mark overdue when there is no deadline or the job is confirmed", () => {
    const open = extractCraftSignals(
      { state: "Offen", subject: "Handwerker" },
      [{ at: null, by: null, text: "noch kein Termin" }],
      Date.UTC(2026, 11, 10)
    );
    assert.equal(open.frist, null);
    assert.equal(open.overdue, false);
    assert.equal(open.escalation, null);

    const done = extractCraftSignals(
      { state: "Offen" },
      [{ at: null, by: "hw", text: "Frist: 01.12.2026 ausgeführt" }],
      Date.UTC(2026, 11, 10)
    );
    assert.equal(done.erledigungsbestaetigung, true);
    assert.equal(done.overdue, false);

    const soon = extractCraftSignals(
      { state: "Offen", FRIST: "2026-12-07" },
      [],
      Date.UTC(2026, 11, 10)
    );
    assert.equal(soon.escalation, "erinnerung");
    assert.equal(soon.handwerkerSource, null);
  });
});

describe("datasec_h_attachment", () => {
  it("defaults to text and refuses TICKETARCHIV", async () => {
    await withSession(async () => {
      const formats: string[] = [];
      const env = await loadAttachment({
        env: "test",
        ticketnr: "32-1",
        deps: {
          getTicketByNr: async () => ({ ok: true, ticket: { ticketnr: "32-1", ticketid: "TID" } }),
          searchByDocumentType: async (opts) => {
            assert.equal(opts.documentType, "TICKETANLAGEN");
            return {
              ok: true,
              httpStatus: 200,
              contentType: "application/xml",
              text: `<item COLLECTID="C9" DATEINAME="scan.pdf"/>`,
              isBinary: false,
            };
          },
          getDocument: async (opts) => {
            formats.push(opts.format ?? "text");
            return {
              ok: true,
              httpStatus: 200,
              contentType: "application/pdf",
              text: "Inhalt",
              isBinary: false,
              base64: "QUJD",
              textChars: 6,
              textEmpty: false,
            };
          },
        },
      });
      assert.deepEqual(formats, ["text"]);
      const json = JSON.stringify(presentEnvelope(env));
      assert.equal(json.includes("QUJD"), false);
      assert.equal(json.includes("\"base64\""), false);
      assert.match(json, /Inhalt/);

      const blocked = await loadAttachment({
        env: "test",
        documentType: "TICKETARCHIV",
        indexField: "COLLECTID",
        indexValue: "1",
        deps: { getDocument: async () => { throw new Error("no"); } },
      });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error ?? "", /TICKETARCHIV/);
    });
  });

  it("returns file bytes and drops oversized base64", async () => {
    await withSession(async () => {
      const small = await loadAttachment({
        env: "test",
        documentType: "TICKETANLAGEN",
        indexField: "COLLECTID",
        indexValue: "C1",
        format: "file",
        deps: {
          getDocument: async (opts) => {
            assert.equal(opts.format, "binary");
            return {
              ok: true,
              httpStatus: 200,
              contentType: "application/pdf",
              text: "",
              isBinary: true,
              base64: "aGVsbG8=",
            };
          },
        },
      });
      const file = (small.data as { items: Array<{ file: { base64?: string } }> }).items[0].file;
      assert.equal(file.base64, "aGVsbG8=");

      const huge = "A".repeat(ATTACHMENT_BASE64_MAX_CHARS + 8);
      const big = await loadAttachment({
        env: "test",
        indexField: "COLLECTID",
        indexValue: "C2",
        format: "both",
        deps: {
          getDocument: async () => ({
            ok: true,
            httpStatus: 200,
            contentType: "application/pdf",
            text: "kurz",
            isBinary: true,
            base64: huge,
          }),
        },
      });
      const item = (big.data as { items: Array<{ text: string; file: { base64?: string; omittedReason?: string } }> }).items[0];
      assert.equal(item.text, "kurz");
      assert.equal(item.file.base64, undefined);
      assert.equal(item.file.omittedReason, "too_large");
    });
  });
});
