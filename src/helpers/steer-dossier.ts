/**
 * One ticket for DataSec-Steuer: core, actors, bucket, notes, history, attachment index.
 * History API is a date-range dump; rows are filtered to this ticket.
 * Attachment bytes stay out unless texts:true (text only, no Base64).
 */
import * as documents from "../documents.js";
import * as rest from "../rest.js";
import * as soap from "../soap.js";
import type { SoapResult } from "../soap.js";
import {
  CallTracker,
  failEnvelope,
  okEnvelope,
  type HelperEnvelope,
} from "./envelope.js";
import { parseAttachmentIndexRows } from "./ticket-briefing.js";
import { classifyTicket, readChannel } from "./steer-classify.js";
import {
  bindExplicitEnv,
  fieldOf,
  parseHistory,
  parseNotes,
  publicHist,
  steer,
} from "./steer-common.js";

const INDEX_ID_FIELDS = ["COLLECTID", "DOCUMENTID", "DOCID"];
const INDEX_NAME_FIELDS = ["DATEINAME", "FILENAME", "NAME", "BETREFF", "TITLE"];

export interface DossierDeps {
  getTicketByNr?: typeof rest.getTicketByNr;
  getNotes?: (ticketnr: string) => Promise<SoapResult>;
  getStateHistory?: (from: string, to: string) => Promise<SoapResult>;
  searchByDocumentType?: typeof documents.searchByDocumentType;
  getDocument?: typeof documents.getDocument;
}

export interface DossierInput {
  env: unknown;
  ticketnr: string;
  texts?: boolean;
  historyFrom?: string;
  historyTo?: string;
  deps?: DossierDeps;
}

function stampRange(ticketCreate: string | undefined, from?: string, to?: string): { from: string; to: string } {
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  const end = to?.trim()
    ? to.trim().length <= 10
      ? `${to.trim()} 23:59:59`
      : to.trim()
    : fmt(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  if (from?.trim()) {
    const start = from.trim().length <= 10 ? `${from.trim()} 00:00:00` : from.trim();
    return { from: start, to: end };
  }
  if (ticketCreate && ticketCreate.length >= 10) {
    return { from: `${ticketCreate.slice(0, 10)} 00:00:00`, to: end };
  }
  const start = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
  return { from: fmt(start), to: end };
}

export async function loadDossier(input: DossierInput): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) {
    return failEnvelope(bound.error, { resolution: { streetAsKeyword: false, ticketnr: input.ticketnr } });
  }
  if (!input.ticketnr?.trim()) {
    return failEnvelope("ticketnr fehlt.", { resolution: { env: bound.env, streetAsKeyword: false } });
  }

  const tracker = new CallTracker();
  const warnings: string[] = [];
  const getTicket = input.deps?.getTicketByNr ?? rest.getTicketByNr.bind(rest);
  const getNotes =
    input.deps?.getNotes ??
    ((nr: string) => soap.getTicketNotes(nr, "", { timeoutMs: 20_000 }));
  const getHist =
    input.deps?.getStateHistory ??
    ((from: string, to: string) => soap.getTicketsStatesHist(from, to, { timeoutMs: 20_000 }));
  const searchDocs =
    input.deps?.searchByDocumentType ?? documents.searchByDocumentType.bind(documents);
  const getDoc = input.deps?.getDocument ?? documents.getDocument.bind(documents);

  try {
    const found = await tracker.track("get_ticket", () =>
      getTicket(input.ticketnr, { timeoutMs: 20_000 })
    );
    if (!found.ok || !found.ticket) {
      return failEnvelope(found.error ?? `Ticket ${input.ticketnr} nicht gefunden`, {
        raw_calls: tracker.calls,
        resolution: { env: bound.env, ticketnr: input.ticketnr, streetAsKeyword: false },
      });
    }
    const ticket = found.ticket;
    const rec = ticket as Record<string, unknown>;
    const ticketid = fieldOf(rec, "ticketid", "TICKETID") ?? null;
    const classified = classifyTicket(ticket);
    const channel = readChannel(ticket);
    const range = stampRange(fieldOf(rec, "create_on", "CREATE_ON"), input.historyFrom, input.historyTo);

    const [notesRes, histRes, attRes] = await Promise.all([
      tracker.track("get_notes", () => getNotes(input.ticketnr)),
      tracker.track("get_state_history", () => getHist(range.from, range.to)),
      ticketid
        ? tracker.track("search_by_document_type", () =>
            searchDocs({
              documentType: "TICKETANLAGEN",
              start: 1,
              max: 20,
              filters: [{ field: "TICKETID", op: "=", val: ticketid }],
              timeoutMs: 20_000,
            })
          )
        : Promise.resolve(null),
    ]);

    if (!notesRes.ok) warnings.push(`Notizen: ${notesRes.errorText ?? "Fehler"}`);
    const notes = notesRes.ok ? parseNotes(notesRes.json, notesRes.returnText) : [];

    let history: ReturnType<typeof publicHist>[] = [];
    if (!histRes.ok) {
      warnings.push(
        `Historie: ${histRes.errorText ?? "Fehler"}. API-Dump ohne Ticketfilter — hier leer.`
      );
    } else {
      const parsed = parseHistory(histRes.json);
      if (parsed.truncated) warnings.push("Historie-Dump gekürzt (max. 2000 Zeilen).");
      history = parsed.events
        .filter((ev) => {
          if (ticketid && ev.ticketId && ev.ticketId === ticketid) return true;
          if (ev.ticketNr && ev.ticketNr === input.ticketnr) return true;
          return false;
        })
        .slice(0, 40)
        .map(publicHist);
      warnings.push(
        "Historie-API liefert den Zeitraum für alle Tickets. Angezeigt werden nur Zeilen dieser Ticketnr/Ticketid."
      );
    }

    if (!ticketid) warnings.push("Anlagen: ticketid fehlt — TICKETANLAGEN braucht TICKETID, nicht die Straße.");
    let attachmentIndex: Array<Record<string, unknown>> = [];
    if (attRes && !attRes.ok && attRes.httpStatus !== 404) {
      warnings.push(`Anlagen: ${attRes.error ?? `HTTP ${attRes.httpStatus}`}`);
    } else if (attRes?.ok) {
      const rows = parseAttachmentIndexRows(attRes.isBinary ? "" : attRes.text ?? "");
      attachmentIndex = rows.slice(0, 20).map((row) => {
        const indexField = INDEX_ID_FIELDS.find((f) => row[f]?.trim());
        return steer({
          filename: INDEX_NAME_FIELDS.map((f) => row[f]).find((v) => v?.trim()) ?? null,
          indexField: indexField ?? null,
          indexValue: indexField ? row[indexField] : null,
          documentType: "TICKETANLAGEN",
        });
      });
    }

    let attachmentTexts: Array<Record<string, unknown>> | undefined;
    if (input.texts) {
      attachmentTexts = [];
      for (const row of attachmentIndex.slice(0, 3)) {
        const indexField = typeof row.indexField === "string" ? row.indexField : "";
        const indexValue = typeof row.indexValue === "string" ? row.indexValue : "";
        if (!indexField || !indexValue) continue;
        const doc = await tracker.track("get_document", () =>
          getDoc({
            documentType: "TICKETANLAGEN",
            indexField,
            indexValue,
            format: "text",
            maxTextChars: 4000,
            timeoutMs: 20_000,
          })
        );
        attachmentTexts.push(
          steer({
            indexField,
            indexValue,
            filename: row.filename ?? null,
            ok: doc.ok,
            text: (doc.text ?? "").slice(0, 4000),
            textChars: doc.textChars ?? (doc.text ?? "").length,
            textEmpty: doc.textEmpty ?? false,
            extractNote: doc.extractNote ?? (doc.ok ? "ok" : "error"),
          })
        );
        if (!doc.ok) warnings.push(`Anlage ${indexValue}: ${doc.error ?? doc.extractNote ?? "Fehler"}`);
      }
      warnings.push("texts: Text-Previews ohne Base64. Datei über datasec_h_attachment format=file.");
    }

    if (!channel.channel) {
      warnings.push(
        "Eingangskanal am Ticket nicht belegt (CHANNEL/EINGANG/TICKETSYSTEM/TYPE). Bleibt leer."
      );
    }

    return okEnvelope(
      steer({
        env: bound.env,
        nr: fieldOf(rec, "ticketnr", "TICKETNR") ?? input.ticketnr,
        id: ticketid,
        subject: fieldOf(rec, "subject", "SUBJECT") ?? null,
        keyword: fieldOf(rec, "keyword", "KEYWORD") ?? null,
        state: fieldOf(rec, "state", "STATE") ?? null,
        partnerid: fieldOf(rec, "partnerid", "PARTNERID") ?? null,
        category: fieldOf(rec, "category", "CATEGORY") ?? null,
        channel: channel.channel,
        channelSource: channel.channelSource,
        bucket: classified.bucket,
        bucketReason: classified.bucketReason,
        flags: classified.flags,
        create_on: fieldOf(rec, "create_on", "CREATE_ON") ?? null,
        update_on: fieldOf(rec, "update_on", "UPDATE_ON") ?? null,
        createdBy: fieldOf(rec, "create_by", "CREATE_BY") ?? null,
        updatedBy: fieldOf(rec, "update_by", "UPDATE_BY") ?? null,
        postkorb: fieldOf(rec, "postkorb", "POSTKORB", "LOGIN") ?? null,
        notes,
        history,
        attachments: attachmentIndex,
        attachmentTexts: attachmentTexts ?? null,
        ticketarchiv: false,
      }),
      {
        resolution: {
          env: bound.env,
          ticketnr: input.ticketnr,
          ticketid,
          streetAsKeyword: false,
          attachmentsVia: "TICKETANLAGEN+TICKETID",
          historyWindow: range,
        },
        warnings,
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      warnings,
      raw_calls: tracker.calls,
      resolution: { env: bound.env, ticketnr: input.ticketnr, streetAsKeyword: false },
    });
  }
}
