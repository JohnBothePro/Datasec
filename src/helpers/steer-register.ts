/**
 * MCP registration for DataSec-Steuer helpers. Called from registerHelperTools.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ann } from "../tool-annotations.js";
import { ensureAuthEnv, envelopeResult, textResult } from "./envelope.js";
import { loadAttachment } from "./steer-attachment.js";
import { loadCraftsman } from "./steer-craftsman.js";
import { loadDossier } from "./steer-dossier.js";
import { loadInbox } from "./steer-inbox.js";
import { WORK_BUCKETS } from "./steer-classify.js";
import {
  attachDocumentGuided,
  forwardGuided,
  sendMailGuided,
} from "./write-guided.js";

const envSchema = z
  .enum(["test", "prod"])
  .describe("Pflicht: exakt test oder prod. Schaltet die Session für diesen Call. Kein stiller Default.");

const debugSchema = z.boolean().optional().describe("true = raw_calls im Envelope");

const mandantsSchema = z
  .array(z.string())
  .max(8)
  .optional()
  .describe("Default Eigenbestand 600, 605, 27, 900. PARTNERID-Präfix, nie eine Straße.");

export function registerSteerTools(server: McpServer): void {
  server.registerTool(
    "datasec_h_inbox",
    {
      annotations: ann.read(),
      description:
        "Stunden-Dashboard DataSec-Steuer: ein Call für Mandantenliste (Default 600, 605, 27, 900). " +
        "PARTNERID-Präfix, nie Straße als KEYWORD. Delta seit since (clientseitig auf create_on/update_on, " +
        "Paging nextCursor bis paging.complete). Klassifikation offen/weiterleitung/handwerkerauftrag/" +
        "rueckmeldung_ausstehend/anwalt/erledigt, letzter Bearbeiter createdBy/updatedBy, Eingangskanal wenn die API ihn liefert. " +
        "includeHistory hängt einen Zeitraum-Dump an (API filtert nicht nach Mandant). env ist Pflicht.",
      inputSchema: {
        env: envSchema,
        mandants: mandantsSchema,
        since: z.string().optional().describe("Delta ab diesem Zeitpunkt (ISO oder YYYY-MM-DD HH:MM:SS)"),
        until: z.string().optional(),
        status: z.string().optional().describe("z.B. offen — Synonym, sonst 1:1 S.STATE"),
        channel: z.string().optional().describe("brief, mail, callcenter, anwaltspost, fax, manuell"),
        bucket: z.enum(WORK_BUCKETS).optional(),
        keyword: z.string().optional().describe("Echtes Schlagwort, keine Straße"),
        subjectLike: z.string().optional(),
        delta: z.enum(["created", "updated", "activity"]).optional().describe("Default activity"),
        pageSize: z.number().int().min(1).max(100).optional().describe("Default 40"),
        pages: z.number().int().min(1).max(4).optional().describe("Seiten je Mandant in diesem Call, Default 2"),
        cursor: z
          .union([z.record(z.number().int().min(1)), z.string()])
          .optional()
          .describe("nextCursor aus dem vorigen Call, je Mandant der nächste start"),
        includeHistory: z.boolean().optional().describe("Default false. true = ein Historie-Dump, clientseitig zugeordnet"),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await loadInbox(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_dossier",
    {
      annotations: ann.read(),
      description:
        "Ein Ticket für DataSec-Steuer: Kern, Kanal, Bucket, createdBy/updatedBy, Notizen, " +
        "Statusverlauf (Zeitraum-Dump, gefiltert auf dieses Ticket), Anlagen-Index TICKETANLAGEN+TICKETID. " +
        "texts:true liefert Text-Previews ohne Base64. TICKETARCHIV wird nicht genutzt. env ist Pflicht. " +
        "datasec_h_ticket_briefing bleibt LIGHT.",
      inputSchema: {
        env: envSchema,
        ticketnr: z.string(),
        texts: z.boolean().optional().describe("Default false. true = bis 3 PDF-Text-Previews, kein Base64"),
        historyFrom: z.string().optional(),
        historyTo: z.string().optional(),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await loadDossier(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_craftsman",
    {
      annotations: ann.read(),
      description:
        "Handwerkeraufträge der Mandanten: Auftrag, Handwerker, Frist, Erledigungsbestätigung, " +
        "Überfälligkeit, Erinnerung ab 2 Tagen, Eskalation ab 7 Tagen, zugeordnete Rückmeldungen aus Notizen. " +
        "Frist wird nie geschätzt — nur Feld FRIST/DEADLINE/REMINDERDATE/FAELLIG oder Notiz 'Frist:'. " +
        "env ist Pflicht. Lesen, kein Schreiben.",
      inputSchema: {
        env: envSchema,
        mandants: mandantsSchema,
        since: z.string().optional(),
        until: z.string().optional(),
        delta: z.enum(["created", "updated", "activity"]).optional(),
        pageSize: z.number().int().min(1).max(100).optional(),
        pages: z.number().int().min(1).max(4).optional(),
        cursor: z.union([z.record(z.number().int().min(1)), z.string()]).optional(),
        noteScan: z.number().int().min(0).max(8).optional().describe("Wie viele Aufträge Notizen laden, Default 8"),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await loadCraftsman(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_attachment",
    {
      annotations: ann.read(),
      description:
        "PDF-Anlage lesen. Default format=text (wie datasec_get_document, kein Base64). " +
        "format=file liefert Base64 bis ca. 1 MB, format=both beides. " +
        "ticketnr liest TICKETANLAGEN über TICKETID. TICKETARCHIV ist gesperrt. env ist Pflicht.",
      inputSchema: {
        env: envSchema,
        ticketnr: z.string().optional(),
        documentType: z.string().optional().describe("Default TICKETANLAGEN"),
        indexField: z.string().optional().describe("z.B. COLLECTID, zusammen mit indexValue"),
        indexValue: z.string().optional(),
        format: z.enum(["text", "file", "both"]).optional().describe("Default text"),
        maxItems: z.number().int().min(1).max(5).optional(),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await loadAttachment(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_forward",
    {
      annotations: ann.write(),
      description:
        "Bearbeiter zuweisen / weiterleiten (SOAP forwardTicket, sReceiver = Login). " +
        "Ohne confirm nur Vorschau. confirm:true schreibt, nach Write-Gate. env test|prod ist Pflicht. Straße ist kein Empfänger.",
      inputSchema: {
        env: envSchema,
        ticketnr: z.string(),
        receiver: z.string().describe("Login des Bearbeiters, kein Freitext-Name und keine Straße"),
        disableDepositCheck: z.boolean().optional(),
        confirm: z.boolean().optional().describe("true führt aus"),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await forwardGuided(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_attach_document",
    {
      annotations: ann.write(),
      description:
        "PDF oder Datei an ein Ticket hängen (REST adddocument, Default TICKETANLAGEN + TICKETID). " +
        "Ohne confirm nur Vorschau ohne Bytes (sha256 + Länge). confirm:true lädt hoch. " +
        "TICKETARCHIV gesperrt. env test|prod ist Pflicht.",
      inputSchema: {
        env: envSchema,
        ticketnr: z.string().optional(),
        ticketid: z.string().optional(),
        filename: z.string(),
        filetype: z.string().optional().describe("Default pdf, oder txt wenn textContent"),
        contentBase64: z.string().optional().describe("Datei-Bytes. Erscheint nicht in der Vorschau"),
        textContent: z.string().optional().describe("Nur für Nicht-PDF. PDF braucht contentBase64"),
        documentType: z.string().optional(),
        indexfields: z.record(z.string()).optional(),
        confirm: z.boolean().optional(),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await attachDocumentGuided(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );

  server.registerTool(
    "datasec_h_send_mail",
    {
      annotations: ann.write(),
      description:
        "Ticketmail senden (SOAP sendTicketMail, DOKU@WEB §2.5.2.23). " +
        "Pflicht: to, subject, body, env. Optional: cc, bcc, attachments. " +
        "Ohne confirm:true nur Vorschau (Empfänger, Betreff, Text), kein Datasec-Aufruf. " +
        "confirm:true sendet nach dem Write-Gate. Fehlt SUCCESS: Versand unklar, nicht wiederholen.",
      inputSchema: {
        env: envSchema,
        ticketnr: z.string(),
        to: z.union([z.string(), z.array(z.string())]).describe("Empfänger, Pflicht"),
        cc: z.union([z.string(), z.array(z.string())]).optional(),
        bcc: z.union([z.string(), z.array(z.string())]).optional(),
        subject: z.string().describe("Betreff, Pflicht"),
        body: z.string().describe("Mailtext, Pflicht"),
        bodyFormat: z.enum(["text", "html"]).optional().describe("Default text: Zeilenumbrüche werden zu <br>"),
        attachments: z
          .array(z.object({ collectid: z.string(), viewname: z.string() }))
          .optional()
          .describe("Bereits archivierte DOKU@WEB-Dokumente"),
        confirm: z.boolean().optional().describe("true sendet. Fehlt oder false = nur Vorschau"),
        debug: debugSchema,
      },
    },
    async (args) => {
      ensureAuthEnv();
      try {
        return envelopeResult(await sendMailGuided(args), undefined, { debug: args.debug });
      } catch (e) {
        return textResult({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    }
  );
}
