/**
 * Ticket PDF attachments as text (default) and/or file bytes.
 * TICKETARCHIV is refused. Upload is a separate write helper.
 */
import * as documents from "../documents.js";
import type { DocRestResult, DocumentFormat } from "../documents.js";
import * as rest from "../rest.js";
import {
  CallTracker,
  failEnvelope,
  okEnvelope,
  type HelperEnvelope,
} from "./envelope.js";
import { parseAttachmentIndexRows } from "./ticket-briefing.js";
import { bindExplicitEnv, fieldOf, steer } from "./steer-common.js";

const INDEX_ID_FIELDS = ["COLLECTID", "DOCUMENTID", "DOCID"];
const INDEX_NAME_FIELDS = ["DATEINAME", "FILENAME", "NAME", "BETREFF", "TITLE"];
/** ~1 MB of base64 stays in the envelope; larger files report byteLength only. */
export const ATTACHMENT_BASE64_MAX_CHARS = 1_400_000;

export interface AttachmentDeps {
  getTicketByNr?: typeof rest.getTicketByNr;
  searchByDocumentType?: typeof documents.searchByDocumentType;
  getDocument?: typeof documents.getDocument;
}

export interface AttachmentInput {
  env: unknown;
  ticketnr?: string;
  documentType?: string;
  indexField?: string;
  indexValue?: string;
  format?: "text" | "file" | "both";
  maxItems?: number;
  deps?: AttachmentDeps;
}

function toApiFormat(format: "text" | "file" | "both"): DocumentFormat {
  if (format === "file") return "binary";
  return format;
}

function presentFile(doc: DocRestResult): Record<string, unknown> | null {
  if (!doc.base64 && !doc.isBinary) return null;
  const byteLength = doc.base64 ? Math.floor((doc.base64.length * 3) / 4) : 0;
  if (doc.base64 && doc.base64.length > ATTACHMENT_BASE64_MAX_CHARS) {
    return {
      contentType: doc.contentType,
      byteLength,
      omittedReason: "too_large",
    };
  }
  return {
    contentType: doc.contentType,
    byteLength,
    base64: doc.base64 ?? null,
  };
}

export async function loadAttachment(input: AttachmentInput): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) {
    return failEnvelope(bound.error, { resolution: { streetAsKeyword: false, ticketarchiv: false } });
  }
  const format = input.format ?? "text";
  const documentType = (input.documentType ?? "TICKETANLAGEN").trim();
  if (/^TICKETARCHIV$/i.test(documentType)) {
    return failEnvelope(
      "TICKETARCHIV ist gesperrt. Anlagen laufen über TICKETANLAGEN + TICKETID.",
      { resolution: { env: bound.env, ticketarchiv: false, streetAsKeyword: false } }
    );
  }

  const tracker = new CallTracker();
  const warnings: string[] = [];
  const getTicket = input.deps?.getTicketByNr ?? rest.getTicketByNr.bind(rest);
  const searchDocs = input.deps?.searchByDocumentType ?? documents.searchByDocumentType.bind(documents);
  const getDoc = input.deps?.getDocument ?? documents.getDocument.bind(documents);
  const maxItems = Math.min(Math.max(input.maxItems ?? 3, 1), 5);
  const apiFormat = toApiFormat(format);

  try {
    const targets: Array<{ indexField: string; indexValue: string; filename: string | null }> = [];
    if (input.indexField && input.indexValue) {
      targets.push({
        indexField: input.indexField,
        indexValue: input.indexValue,
        filename: null,
      });
    } else if (input.ticketnr) {
      const found = await tracker.track("get_ticket", () =>
        getTicket(input.ticketnr!, { timeoutMs: 20_000 })
      );
      if (!found.ok || !found.ticket) {
        return failEnvelope(found.error ?? `Ticket ${input.ticketnr} nicht gefunden`, {
          raw_calls: tracker.calls,
          resolution: { env: bound.env, streetAsKeyword: false, ticketarchiv: false },
        });
      }
      const ticketid = fieldOf(found.ticket as Record<string, unknown>, "ticketid", "TICKETID");
      if (!ticketid) {
        return failEnvelope("ticketid fehlt — TICKETANLAGEN lässt sich nicht über die Ticketnr filtern.", {
          raw_calls: tracker.calls,
          resolution: { env: bound.env, ticketnr: input.ticketnr, streetAsKeyword: false },
        });
      }
      const att = await tracker.track("search_by_document_type", () =>
        searchDocs({
          documentType,
          start: 1,
          max: maxItems,
          filters: [{ field: "TICKETID", op: "=", val: ticketid }],
          timeoutMs: 20_000,
        })
      );
      if (!att.ok && att.httpStatus !== 404) {
        return failEnvelope(att.error ?? `Anlagen HTTP ${att.httpStatus}`, {
          raw_calls: tracker.calls,
          warnings,
          resolution: { env: bound.env, documentType, streetAsKeyword: false },
        });
      }
      const rows = parseAttachmentIndexRows(att.ok && !att.isBinary ? att.text : "");
      for (const row of rows.slice(0, maxItems)) {
        const indexField = INDEX_ID_FIELDS.find((f) => row[f]?.trim());
        if (!indexField) continue;
        targets.push({
          indexField,
          indexValue: row[indexField],
          filename: INDEX_NAME_FIELDS.map((f) => row[f]).find((v) => v?.trim()) ?? null,
        });
      }
      if (!targets.length) warnings.push("Keine Anlagen unter TICKETANLAGEN für dieses Ticket.");
    } else {
      return failEnvelope("ticketnr oder indexField+indexValue angeben.", {
        resolution: { env: bound.env, streetAsKeyword: false },
      });
    }

    const items: Array<Record<string, unknown>> = [];
    for (const target of targets) {
      const doc = await tracker.track("get_document", () =>
        getDoc({
          documentType,
          indexField: target.indexField,
          indexValue: target.indexValue,
          format: apiFormat,
          maxTextChars: 20_000,
          timeoutMs: 30_000,
        })
      );
      const file = format === "text" ? null : presentFile(doc);
      const item = steer({
        filename: target.filename,
        documentType,
        indexField: target.indexField,
        indexValue: target.indexValue,
        ok: doc.ok,
        error: doc.error ?? null,
        text: format === "file" ? null : (doc.text ?? ""),
        textChars: doc.textChars ?? (format === "file" ? 0 : (doc.text ?? "").length),
        textEmpty: doc.textEmpty ?? false,
        extractNote: doc.extractNote ?? null,
        file,
      });
      if (format === "text") delete (item as { file?: unknown }).file;
      items.push(item);
      if (!doc.ok) warnings.push(`Dokument ${target.indexValue}: ${doc.error ?? doc.extractNote ?? "Fehler"}`);
      if (file && "omittedReason" in file) {
        warnings.push(`Datei ${target.indexValue} ist zu groß für den Envelope (byteLength bleibt).`);
      }
    }

    if (format === "text") {
      warnings.push("format=text ist der Default (wie datasec_get_document). format=file oder both für Bytes.");
    }

    return okEnvelope(
      steer({
        env: bound.env,
        format,
        documentType,
        ticketnr: input.ticketnr ?? null,
        ticketarchiv: false,
        items,
      }),
      {
        resolution: {
          env: bound.env,
          streetAsKeyword: false,
          ticketarchiv: false,
          format,
          documentType,
        },
        warnings,
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      warnings,
      raw_calls: tracker.calls,
      resolution: { env: bound.env, streetAsKeyword: false, ticketarchiv: false },
    });
  }
}
