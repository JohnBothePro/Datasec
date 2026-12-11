/**
 * Guided writes: preview unless confirm=true, then existing write gate.
 */
import { createHash } from "node:crypto";
import { canWrite, getAuth } from "../auth.js";
import { session, STATE_CODES } from "../client.js";
import * as documents from "../documents.js";
import * as rest from "../rest.js";
import * as soap from "../soap.js";
import {
  CallTracker,
  envelopeData,
  failEnvelope,
  okEnvelope,
  type HelperEnvelope,
} from "./envelope.js";
import { mapTopic } from "./topic.js";
import { resolvePlace } from "./resolve-place.js";
import { assertNotStreetKeyword } from "./find-tickets.js";
import { looksLikeStreet } from "./normalize.js";
import { bindExplicitEnv, bindOptionalEnv, fieldOf, steer } from "./steer-common.js";
import {
  buildAttachmentParam,
  renderMailtext,
  validateMailInput,
  type AttachmentRef,
} from "../ticket-mail.js";

/** Same rules as raw tools (`gateWrite` in tools.ts / tools-extended.ts). */
export function checkWriteGate(confirm: boolean | undefined): string | null {
  const auth = getAuth();
  if (auth && !canWrite(auth)) {
    return (
      `Schreibzugriff verweigert: Rolle '${auth.role}' (Key: ${auth.name}) ` +
      "darf keine Write-Tools nutzen. Benötigt role write|admin."
    );
  }
  if (!session.writesEnabled) {
    return (
      "Schreibzugriff deaktiviert (DATASEC_WRITES_ENABLED=false). " +
      "Zum Aktivieren: DATASEC_WRITES_ENABLED=true setzen und Server neu starten." +
      (auth?.role === "read"
        ? " (Hinweis: read-Keys können Writes nicht aktivieren.)"
        : "")
    );
  }
  if (session.requireConfirm && confirm !== true) {
    return (
      "Bestätigung fehlt: DATASEC_REQUIRE_CONFIRM=true verlangt confirm:true. " +
      "Bitte den Aufruf mit confirm:true wiederholen."
    );
  }
  return null;
}

function normalizeState(code: string): string {
  const key = code.trim().toUpperCase().replace(/\s+/g, "_");
  return STATE_CODES[key] ?? code.trim();
}

export interface CreateTicketGuidedInput {
  subject: string;
  partner?: string;
  partnerId?: string;
  keyword?: string;
  topic?: string;
  category?: string;
  channel?: string;
  description?: string;
  type?: string;
  plz?: string;
  ticketgroup?: string;
  fieldvalues?: string;
  priority?: string;
  ticketsystem?: string;
  mandant?: string;
  street?: string;
  houseNumbers?: string[] | string;
  confirm?: boolean;
  /** When set, switches the session. Omitted keeps DATASEC_ENV. */
  env?: unknown;
}

export async function createTicketGuided(
  input: CreateTicketGuidedInput
): Promise<HelperEnvelope> {
  const tracker = new CallTracker();
  const warnings: string[] = [];
  const envBound = bindOptionalEnv(input.env);
  if (!envBound.ok) {
    return failEnvelope(envBound.error, { resolution: { streetAsKeyword: false } });
  }

  try {
    const topic = mapTopic(input.topic ?? input.keyword);
    let keyword = input.keyword;
    if (!keyword && topic.matched && topic.keywords[0]) {
      keyword = topic.keywords[0];
    }
    if (keyword) {
      try {
        assertNotStreetKeyword(keyword, "keyword");
      } catch (e) {
        return failEnvelope(e instanceof Error ? e.message : String(e), {
          resolution: { streetAsKeyword: false },
        });
      }
    }

    let partner = input.partner ?? input.partnerId;
    if (!partner && (input.mandant || input.street || input.houseNumbers)) {
      const resolved = await resolvePlace({
        mandant: input.mandant,
        street: input.street,
        houseNumbers: input.houseNumbers,
      });
      if (resolved.raw_calls) tracker.calls.push(...resolved.raw_calls);
      warnings.push(...(resolved.warnings ?? []));
      const pids = envelopeData<{ partnerIds: string[] }>(resolved)?.partnerIds ?? [];
      if (pids.length === 1) {
        partner = pids[0];
      } else if (pids.length > 1) {
        warnings.push(
          "Mehrere Partner — Vorschau ohne Partner. Vor confirm einen wählen (kein stilles Picken)."
        );
      }
    }

    const planned = {
      subject: input.subject,
      partner: partner ?? "",
      keyword: keyword ?? "",
      category: input.category,
      channel: input.channel,
      description: input.description,
      type: input.type,
      plz: input.plz,
      ticketgroup: input.ticketgroup,
      fieldvalues: input.fieldvalues,
      priority: input.priority,
      ticketsystem: input.ticketsystem,
    };

    const missing: string[] = [];
    if (!planned.subject) missing.push("subject");
    if (!planned.partner) missing.push("partner");
    if (!planned.keyword) missing.push("keyword");
    if (missing.length) {
      warnings.push(`Pflichtfelder fehlen: ${missing.join(", ")}.`);
    }

    if (input.confirm !== true) {
      return okEnvelope(
        {
          mode: "preview",
          action: "create_ticket",
          planned,
          message:
            "Kein Schreibzugriff. Prüfe den geplanten Payload und rufe mit confirm:true erneut auf.",
        },
        {
          resolution: { topic, streetAsKeyword: false, confirm: false },
          warnings,
          raw_calls: tracker.calls,
        }
      );
    }

    const blocked = checkWriteGate(true);
    if (blocked) {
      return failEnvelope(blocked, {
        data: { mode: "blocked", action: "create_ticket", planned },
        resolution: { topic, confirm: true },
        warnings,
        raw_calls: tracker.calls,
      });
    }
    if (missing.length) {
      return failEnvelope(`Kann nicht anlegen, Pflichtfelder fehlen: ${missing.join(", ")}`, {
        data: { mode: "blocked", planned },
        warnings,
        raw_calls: tracker.calls,
      });
    }

    const result = await tracker.track("create_ticket", () => soap.createTicket(planned));
    return okEnvelope(
      {
        mode: "executed",
        action: "create_ticket",
        planned,
        ok: result.ok,
        httpStatus: result.httpStatus,
        success: result.success,
        errorText: result.errorText,
        infoText: result.infoText,
        data: result.json,
        returnText: result.returnText,
      },
      {
        resolution: { topic, streetAsKeyword: false, confirm: true },
        warnings,
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      warnings,
      raw_calls: tracker.calls,
    });
  }
}

export interface AddNoteGuidedInput {
  ticketnr: string;
  note: string;
  checkDuplicates?: boolean;
  confirm?: boolean;
  env?: unknown;
}

export async function addNoteGuided(
  input: AddNoteGuidedInput
): Promise<HelperEnvelope> {
  const envBound = bindOptionalEnv(input.env);
  if (!envBound.ok) return failEnvelope(envBound.error);
  const tracker = new CallTracker();
  const warnings: string[] = [];
  const planned = {
    ticketnr: input.ticketnr,
    note: input.note,
    noteLength: input.note?.length ?? 0,
    env: envBound.env,
  };

  if (input.confirm !== true) {
    return okEnvelope(
      {
        mode: "preview",
        action: "add_note",
        planned,
        message: "Notiz wird nicht geschrieben. confirm:true zum Ausführen.",
      },
      { resolution: { confirm: false }, warnings }
    );
  }

  const blocked = checkWriteGate(true);
  if (blocked) {
    return failEnvelope(blocked, {
      data: { mode: "blocked", action: "add_note", planned },
    });
  }

  try {
    let duplicateWarning: string | null = null;
    if (input.checkDuplicates !== false) {
      const existing = await tracker.track("get_notes", () =>
        soap.getTicketNotes(input.ticketnr)
      );
      const blob = (existing.returnText ?? "") + JSON.stringify(existing.json ?? "");
      const snippet = input.note.trim().slice(0, 80);
      if (snippet.length >= 8 && blob.includes(snippet)) {
        duplicateWarning =
          "Mögliche Duplikat-Notiz: ähnlicher Text bereits vorhanden (checkDuplicates).";
        warnings.push(duplicateWarning);
      }
    }
    const result = await tracker.track("add_note", () =>
      soap.addTicketNote(input.ticketnr, input.note)
    );
    return okEnvelope(
      {
        mode: "executed",
        action: "add_note",
        planned,
        duplicateWarning,
        ok: result.ok,
        httpStatus: result.httpStatus,
        success: result.success,
        errorText: result.errorText,
        infoText: result.infoText,
        data: result.json,
      },
      { resolution: { confirm: true }, warnings, raw_calls: tracker.calls }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      warnings,
      raw_calls: tracker.calls,
    });
  }
}

export interface SetStateGuidedInput {
  ticketnr: string;
  state: string;
  notice?: string;
  param?: string;
  confirm?: boolean;
  env?: unknown;
}

export async function setStateGuided(
  input: SetStateGuidedInput
): Promise<HelperEnvelope> {
  const envBound = bindOptionalEnv(input.env);
  if (!envBound.ok) return failEnvelope(envBound.error);
  const tracker = new CallTracker();
  const appliedState = normalizeState(input.state);
  const planned = {
    ticketnr: input.ticketnr,
    requestedState: input.state,
    appliedState,
    notice: input.notice,
    param: input.param,
  };

  if (input.confirm !== true) {
    return okEnvelope(
      {
        mode: "preview",
        action: "set_state",
        planned,
        message: "Status wird nicht gesetzt. confirm:true zum Ausführen.",
      },
      { resolution: { confirm: false, appliedState } }
    );
  }

  const blocked = checkWriteGate(true);
  if (blocked) {
    return failEnvelope(blocked, {
      data: { mode: "blocked", action: "set_state", planned },
    });
  }

  try {
    const result = await tracker.track("set_state", () =>
      soap.setTicketState(input.ticketnr, appliedState, {
        notice: input.notice,
        param: input.param,
      })
    );
    return okEnvelope(
      {
        mode: "executed",
        action: "set_state",
        planned,
        ok: result.ok,
        httpStatus: result.httpStatus,
        success: result.success,
        errorText: result.errorText,
        infoText: result.infoText,
        data: result.json,
      },
      { resolution: { confirm: true, appliedState }, raw_calls: tracker.calls }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      raw_calls: tracker.calls,
    });
  }
}

export interface ForwardGuidedInput {
  env: unknown;
  ticketnr: string;
  receiver: string;
  disableDepositCheck?: boolean;
  confirm?: boolean;
  deps?: {
    forwardTicket?: typeof soap.forwardTicket;
  };
}

export async function forwardGuided(input: ForwardGuidedInput): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) return failEnvelope(bound.error, { resolution: { streetAsKeyword: false } });
  if (input.receiver && looksLikeStreet(input.receiver)) {
    return failEnvelope(
      `HARD-NO: Empfänger '${input.receiver}' sieht nach einer Straße aus. forwardTicket erwartet ein Login (sReceiver), keine Adresse.`,
      { resolution: { env: bound.env, streetAsKeyword: false } }
    );
  }
  const planned = {
    env: bound.env,
    ticketnr: input.ticketnr,
    receiver: input.receiver,
    disableDepositCheck: input.disableDepositCheck === true,
  };
  if (!planned.ticketnr || !planned.receiver) {
    return failEnvelope("ticketnr und receiver (Login des Bearbeiters) sind Pflicht.", {
      data: { mode: "preview", action: "forward", planned },
      resolution: { env: bound.env, confirm: false, streetAsKeyword: false },
    });
  }
  if (input.confirm !== true) {
    return okEnvelope(
      {
        mode: "preview",
        action: "forward",
        planned,
        message:
          "Keine Weiterleitung. confirm:true setzt den Bearbeiter über SOAP forwardTicket (sReceiver = Login).",
      },
      { resolution: { env: bound.env, confirm: false, streetAsKeyword: false } }
    );
  }
  const blocked = checkWriteGate(true);
  if (blocked) {
    return failEnvelope(blocked, {
      data: { mode: "blocked", action: "forward", planned },
      resolution: { env: bound.env, confirm: true },
    });
  }
  const tracker = new CallTracker();
  const forward = input.deps?.forwardTicket ?? soap.forwardTicket.bind(soap);
  try {
    const result = await tracker.track("forward_ticket", () =>
      forward(planned.ticketnr, planned.receiver, planned.disableDepositCheck)
    );
    return okEnvelope(
      {
        mode: "executed",
        action: "forward",
        planned,
        ok: result.ok,
        httpStatus: result.httpStatus,
        success: result.success,
        errorText: result.errorText,
        infoText: result.infoText,
        data: result.json,
      },
      { resolution: { env: bound.env, confirm: true, streetAsKeyword: false }, raw_calls: tracker.calls }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      raw_calls: tracker.calls,
      resolution: { env: bound.env, confirm: true },
    });
  }
}

export interface AttachDocumentGuidedInput {
  env: unknown;
  ticketnr?: string;
  ticketid?: string;
  filename: string;
  filetype?: string;
  contentBase64?: string;
  textContent?: string;
  documentType?: string;
  indexfields?: Record<string, string>;
  confirm?: boolean;
  deps?: {
    getTicketByNr?: typeof rest.getTicketByNr;
    archiveRest?: typeof documents.archiveDocumentRest;
  };
}

function materializeUpload(input: AttachDocumentGuidedInput):
  | { ok: true; base64: string; byteLength: number; sha256: string }
  | { ok: false; error: string } {
  const filetype = (input.filetype ?? (input.textContent && !input.contentBase64 ? "txt" : "pdf")).toLowerCase();
  if (input.contentBase64?.trim()) {
    const cleaned = input.contentBase64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      return { ok: false, error: "contentBase64 ist kein gültiges Base64." };
    }
    const buf = Buffer.from(cleaned, "base64");
    if (!buf.length) return { ok: false, error: "Datei ist leer." };
    return {
      ok: true,
      base64: cleaned,
      byteLength: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  }
  if (input.textContent != null) {
    if (filetype === "pdf") {
      return { ok: false, error: "PDF braucht contentBase64. textContent wird nicht in ein PDF umgewandelt." };
    }
    const buf = Buffer.from(input.textContent, "utf8");
    if (!buf.length) return { ok: false, error: "textContent ist leer." };
    return {
      ok: true,
      base64: buf.toString("base64"),
      byteLength: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  }
  return { ok: false, error: "contentBase64 oder textContent fehlt." };
}

export async function attachDocumentGuided(
  input: AttachDocumentGuidedInput
): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) return failEnvelope(bound.error, { resolution: { streetAsKeyword: false, ticketarchiv: false } });
  const documentType = (input.documentType ?? "TICKETANLAGEN").trim();
  if (/^TICKETARCHIV$/i.test(documentType)) {
    return failEnvelope("TICKETARCHIV ist gesperrt. Anlagen nach TICKETANLAGEN mit TICKETID.", {
      resolution: { env: bound.env, ticketarchiv: false, streetAsKeyword: false },
    });
  }
  const bytes = materializeUpload(input);
  const planned: Record<string, unknown> = {
    env: bound.env,
    action: "attach_document",
    documentType,
    ticketnr: input.ticketnr ?? null,
    ticketid: input.ticketid ?? null,
    filename: input.filename,
    filetype: input.filetype ?? (input.textContent && !input.contentBase64 ? "txt" : "pdf"),
    byteLength: bytes.ok ? bytes.byteLength : null,
    sha256: bytes.ok ? bytes.sha256 : null,
  };
  if (!bytes.ok || !input.filename?.trim() || (!input.ticketnr && !input.ticketid)) {
    const missing = [
      !input.filename?.trim() ? "filename" : null,
      !input.ticketnr && !input.ticketid ? "ticketnr oder ticketid" : null,
      !bytes.ok ? bytes.error : null,
    ].filter(Boolean);
    return failEnvelope(`Anhang unvollständig: ${missing.join("; ")}`, {
      data: { mode: "preview", action: "attach_document", planned },
      resolution: { env: bound.env, confirm: false, ticketarchiv: false },
    });
  }
  if (input.confirm !== true) {
    return okEnvelope(
      {
        mode: "preview",
        action: "attach_document",
        planned,
        message:
          "Kein Upload. confirm:true archiviert über REST adddocument nach TICKETANLAGEN (TICKETID wird beim Ausführen gelesen). Bytes stehen nicht in dieser Vorschau.",
      },
      { resolution: { env: bound.env, confirm: false, ticketarchiv: false, streetAsKeyword: false } }
    );
  }
  const blocked = checkWriteGate(true);
  if (blocked) {
    return failEnvelope(blocked, {
      data: { mode: "blocked", action: "attach_document", planned },
      resolution: { env: bound.env, confirm: true, ticketarchiv: false },
    });
  }

  const tracker = new CallTracker();
  const getTicket = input.deps?.getTicketByNr ?? rest.getTicketByNr.bind(rest);
  const archive = input.deps?.archiveRest ?? documents.archiveDocumentRest.bind(documents);
  try {
    let ticketid = input.ticketid?.trim() || "";
    if (!ticketid) {
      const found = await tracker.track("get_ticket", () => getTicket(input.ticketnr!, { timeoutMs: 20_000 }));
      if (!found.ok || !found.ticket) {
        return failEnvelope(found.error ?? `Ticket ${input.ticketnr} nicht gefunden`, {
          data: { mode: "blocked", action: "attach_document", planned },
          raw_calls: tracker.calls,
          resolution: { env: bound.env, confirm: true },
        });
      }
      ticketid = fieldOf(found.ticket as Record<string, unknown>, "ticketid", "TICKETID") ?? "";
      if (!ticketid) {
        return failEnvelope("ticketid fehlt — Upload nach TICKETANLAGEN braucht die interne ID.", {
          data: { mode: "blocked", planned },
          raw_calls: tracker.calls,
        });
      }
    }
    const indexfields: Record<string, string> = {
      ...(input.indexfields ?? {}),
      TICKETID: ticketid,
      DATEINAME: input.filename,
    };
    const result = await tracker.track("archive_document_rest", () =>
      archive({
        documentType,
        indexfields,
        inputfileBase64: bytes.base64,
        filetype: String(planned.filetype),
        ticketid,
      })
    );
    return okEnvelope(
      {
        mode: "executed",
        action: "attach_document",
        planned: { ...planned, ticketid },
        ok: result.ok,
        httpStatus: result.httpStatus,
        error: result.error,
        responseSnippet: result.text?.slice(0, 500) ?? "",
      },
      {
        resolution: { env: bound.env, confirm: true, ticketarchiv: false, streetAsKeyword: false },
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      raw_calls: tracker.calls,
      resolution: { env: bound.env, confirm: true },
    });
  }
}

export interface SendMailGuidedInput {
  env: unknown;
  ticketnr: string;
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  body?: string;
  bodyFormat?: "text" | "html";
  attachments?: AttachmentRef[];
  confirm?: boolean;
  deps?: {
    sendTicketMail?: typeof soap.sendTicketMail;
  };
}

const MAIL_UNCLEAR =
  "Versand unklar, nicht wiederholen. Datasec hat kein SUCCESS=true geliefert. Im Ticket prüfen und nicht erneut senden.";

export async function sendMailGuided(input: SendMailGuidedInput): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) return failEnvelope(bound.error, { resolution: { streetAsKeyword: false } });

  const validated = validateMailInput({
    ticketnr: input.ticketnr,
    to: input.to ?? "",
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject ?? "",
    body: input.body ?? "",
  });
  const bodyFormat = input.bodyFormat ?? "text";
  const planned = steer({
    env: bound.env,
    ticketnr: input.ticketnr,
    to: validated.to,
    cc: validated.cc,
    bcc: validated.bcc,
    subject: input.subject ?? "",
    body: input.body ?? "",
    text: input.body ?? "",
    bodyFormat,
    attachments: input.attachments ?? [],
  });

  if (validated.errors.length) {
    return failEnvelope(validated.errors.join(" "), {
      data: { mode: "blocked", action: "send_mail", planned, sent: false },
      resolution: { env: bound.env, confirm: input.confirm === true, executed: false, streetAsKeyword: false },
    });
  }

  if (input.confirm !== true) {
    return okEnvelope(
      {
        mode: "preview",
        action: "send_mail",
        planned,
        sent: false,
        message:
          "Nichts gesendet. Vorschau prüfen und denselben Aufruf mit confirm:true wiederholen (SOAP sendTicketMail §2.5.2.23).",
      },
      { resolution: { env: bound.env, confirm: false, executed: false, streetAsKeyword: false } }
    );
  }

  const blocked = checkWriteGate(true);
  if (blocked) {
    return failEnvelope(blocked, {
      data: { mode: "blocked", action: "send_mail", planned, sent: false },
      resolution: { env: bound.env, confirm: true, executed: false },
    });
  }

  const tracker = new CallTracker();
  const send = input.deps?.sendTicketMail ?? soap.sendTicketMail.bind(soap);
  try {
    const result = await tracker.track("send_ticket_mail", () =>
      send({
        ticketnr: input.ticketnr,
        receivers: validated.to,
        cc: validated.cc,
        bcc: validated.bcc,
        subject: input.subject ?? "",
        mailtext: renderMailtext(input.body ?? "", bodyFormat),
        attachment: buildAttachmentParam(input.attachments),
      })
    );
    const sent = result.ok && result.success === true;
    if (result.ok && result.success !== true) {
      return failEnvelope(MAIL_UNCLEAR, {
        data: {
          mode: "unclear",
          action: "send_mail",
          planned,
          sent: false,
          success: result.success ?? null,
          httpStatus: result.httpStatus,
          errorText: result.errorText ?? null,
          infoText: result.infoText ?? null,
        },
        warnings: [MAIL_UNCLEAR],
        raw_calls: tracker.calls,
        resolution: { env: bound.env, confirm: true, executed: false },
      });
    }
    if (!sent) {
      return failEnvelope(result.errorText || "Ticketmail nicht gesendet.", {
        data: {
          mode: "executed",
          action: "send_mail",
          planned,
          sent: false,
          success: result.success ?? null,
          httpStatus: result.httpStatus,
          errorText: result.errorText ?? null,
        },
        raw_calls: tracker.calls,
        resolution: { env: bound.env, confirm: true, executed: true },
      });
    }
    return okEnvelope(
      {
        mode: "executed",
        action: "send_mail",
        planned,
        sent: true,
        success: true,
        httpStatus: result.httpStatus,
        infoText: result.infoText,
      },
      {
        resolution: { env: bound.env, confirm: true, executed: true, streetAsKeyword: false },
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      data: { mode: "executed", action: "send_mail", planned, sent: false },
      raw_calls: tracker.calls,
      resolution: { env: bound.env, confirm: true, executed: false },
    });
  }
}
