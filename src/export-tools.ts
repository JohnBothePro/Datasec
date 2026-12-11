/**
 * MCP-Tools für den Ticket-Export (nur lesend gegen Datasec, schreibt lokale Export-Dateien).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { relative } from "node:path";
import { session } from "./client.js";
import { getAuth, isAdmin } from "./auth.js";
import { blockedSet, isPostkorbBlocked } from "./postkorb-guard.js";
import { ann } from "./tool-annotations.js";
import { defaultExportDir, exportTicket, exportTickets, redactBank } from "./ticket-export.js";
import { pollOnce, readWatchEvents, watchStatus } from "./ticket-watch.js";
import { archiveStatus } from "./archive/start.js";

export const EXPORT_TOOL_NAMES = ["datasec_export_ticket", "datasec_export_tickets", "datasec_watch_status", "datasec_watch_events", "datasec_watch_poll_now", "datasec_ticketarchiv_status"] as const;

function textResult(data: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], isError };
}

function batchName(prefix: string, given?: string): string {
  if (given && given.trim()) return given.trim();
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const common = {
  includeFiles: z.boolean().optional().describe("Originaldateien (PDF/Anhänge) speichern. Default true; false = nur Texte + JSON."),
  maxDocs: z.number().int().min(1).max(500).optional().describe("Max. Dokumente/Mails je Ticket (Default 80)"),
  maxHistoryDays: z.number().int().min(1).max(1000).optional().describe("Max. Tage Statushistorie je Ticket (Default 120; Datasec erlaubt nur Tagesfenster)"),
  batchName: z.string().optional().describe("Name des Export-Ordners (Default export-/batch-<Zeitstempel>)"),
};

export function registerExportTools(server: McpServer): void {
  server.registerTool(
    "datasec_export_ticket",
    {
      annotations: ann.read(),
      description:
        "Export EINES Tickets mit vollständigem Bearbeitungsverlauf (Eingang → Abschluss) als Trainingsmaterial. NUR LESEND. " +
        "Sammelt Ticket-Kern, alle Kommentare/Notizen (Datum, Verfasser, Postkorb, voller Text), Chat-Nachrichten, Prozessfeld-Kommentare, " +
        "Status-/Aktionshistorie (Wiedervorlagen, Weiterleitungen, Wiedereröffnungen, Abschluss), Verknüpfungen, Mails rein/raus + Anlagen " +
        "(Original + extrahierter Text) und Mieter-/Objektkontext. Schreibt auf dem Server <exports>/<batchName>/<ticketnr>/ " +
        "ticket.json, timeline.md, anlagen/. Antwort: Pfad, Zusammenfassung (ohne Bankdaten), Zähler, Lücken. Admin-Key nötig.",
      inputSchema: {
        ticketnr: z.string().optional().describe("Ticketnummer, z.B. 32-261119-00474"),
        ticketid: z.string().optional().describe("Alternativ Ticket-ID"),
        ...common,
      },
    },
    async ({ ticketnr, ticketid, includeFiles, maxDocs, maxHistoryDays, batchName: bn }) => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Export nur mit Admin-Key." }, true);
      if (!ticketnr && !ticketid) return textResult({ ok: false, error: "ticketnr oder ticketid angeben." }, true);
      const base = defaultExportDir();
      const name = batchName("export", bn);
      const r = await exportTicket({ ticketnr, ticketid, outDir: `${base}/${name}`, includeFiles, maxDocs, maxHistoryDays });
      if (!r.ok || !r.data) return textResult({ ok: false, env: session.env, error: r.error }, true);
      const d = r.data;
      return textResult({
        ok: true,
        env: session.env,
        ticketnr: d.ticketnr,
        dir: r.dir,
        relDir: r.dir ? relative(base, r.dir) : null,
        files: ["ticket.json", "timeline.md", ...d.attachments.flatMap((a) => [a.file, a.textFile, ...a.mailAttachments.flatMap((m) => [m.file, m.textFile])]).filter(Boolean)],
        context: d.context,
        summary: { ...d.summary, schritte: (d.summary.schritte as string[]).map(redactBank) },
        containsBankData: d.containsBankData,
        commentTypes: [...new Set(d.comments.map((c) => c.source))],
        datenherkunft: d.datenherkunft,
        postkorbHistory: d.postkorbHistory,
        watch: d.watch,
        gaps: d.gaps,
        warnings: d.warnings,
        timings: d.timings,
        callStats: d.callStats,
        attachmentStats: d.attachments.map((a) => ({ t: a.documentType, b: a.bytes, h: a.sha256 ?? null, x: a.textChars, e: a.extractNote, err: a.error ?? null, m: a.mailAttachments.map((m) => ({ b: m.bytes, h: m.sha256 ?? null, n: m.filename.split('.').pop()?.toLowerCase() ?? '', err: m.error ?? null })) })),
      });
    }
  );

  server.registerTool(
    "datasec_export_tickets",
    {
      annotations: ann.read(),
      description:
        "Batch-Export vieler Tickets (wie datasec_export_ticket je Ticket) nach Filter + index.csv. NUR LESEND. " +
        "Filter: state (S.STATE-Code, Default CLOSED), keyword (* erlaubt), category (enthält, clientseitig), postkorb (LOGIN), " +
        "createdFrom/createdTo (YYYY-MM-DD), mandant (PARTNERID-Prefix), subjectLike. max Default 10 (≤500). " +
        "Statushistorie wird pro Tag gecacht → weitere Tickets desselben Zeitraums sind schnell. Admin-Key nötig.",
      inputSchema: {
        keyword: z.string().optional(),
        category: z.string().optional(),
        postkorb: z.string().optional(),
        state: z.string().optional().describe("S.STATE-Code, Default CLOSED; leer '' = alle"),
        createdFrom: z.string().optional(),
        createdTo: z.string().optional(),
        mandant: z.string().optional(),
        subjectLike: z.string().optional(),
        max: z.number().int().min(1).max(500).optional(),
        start: z.number().int().min(1).optional(),
        ...common,
      },
    },
    async (a) => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Export nur mit Admin-Key." }, true);
      const blocked = blockedSet(getAuth());
      const r = await exportTickets({
        filter: {
          keyword: a.keyword,
          category: a.category,
          postkorb: a.postkorb,
          state: a.state,
          createdFrom: a.createdFrom,
          createdTo: a.createdTo,
          mandant: a.mandant,
          subjectLike: a.subjectLike,
        },
        max: a.max,
        start: a.start,
        outDir: defaultExportDir(),
        batchName: batchName("batch", a.batchName),
        includeFiles: a.includeFiles,
        maxDocs: a.maxDocs,
        maxHistoryDays: a.maxHistoryDays,
        skip: blocked ? (t) => isPostkorbBlocked([t.postkorb, t.ticketmailbox], blocked) : undefined,
      });
      return textResult({ env: session.env, ...r }, !r.ok);
    }
  );

  server.registerTool(
    "datasec_watch_status",
    {
      annotations: ann.read(),
      description:
        "Status des Mitschreibers (nur lesend gegen Datasec): Konfiguration, letzter Lauf, Anzahl Ereignisse, Last (Requests/Lauf), Protokolldateien. " +
        "Der Mitschreiber fragt im Dienst alle 10 min geänderte Tickets ab und protokolliert Status-/Postkorb-/Bearbeiter-Wechsel lokal auf dem Server. Admin-Key nötig.",
      inputSchema: {},
    },
    async () => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Nur mit Admin-Key." }, true);
      return textResult({ ok: true, env: session.env, ...watchStatus() });
    }
  );

  server.registerTool(
    "datasec_watch_events",
    {
      annotations: ann.read(),
      description: "Mitschreiber-Protokoll lesen (lokale Datei, kein Datasec-Aufruf): Ereignisse zu einem Ticket oder seit einem Zeitpunkt. Admin-Key nötig.",
      inputSchema: {
        ticketnr: z.string().optional(),
        ticketid: z.string().optional(),
        since: z.string().optional().describe("YYYY-MM-DD[ HH:MM:SS], nur Ereignisse ab dann"),
        limit: z.number().int().min(1).max(2000).optional().describe("Default 200 (letzte)"),
      },
    },
    async ({ ticketnr, ticketid, since, limit }) => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Nur mit Admin-Key." }, true);
      const r = readWatchEvents({ ticketnr, ticketid, sinceDay: since, limit: limit ?? 200 });
      return textResult({ ok: true, protokollSeit: r.startedAt, anzahl: r.events.length, events: r.events });
    }
  );

  server.registerTool(
    "datasec_watch_poll_now",
    {
      annotations: ann.read(),
      description:
        "Einen Mitschreiber-Lauf sofort ausführen (nur lesende Datasec-Abfragen: Ticketsuche UPDATE_ON>=Cursor + getTicketsStatesHist; schreibt nur ins lokale Protokoll). " +
        "Läuft auch, wenn der Takt in watch.json deaktiviert ist (force). Admin-Key nötig.",
      inputSchema: {},
    },
    async () => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Nur mit Admin-Key." }, true);
      const r = await pollOnce({ force: true });
      return textResult({ env: session.env, ...r });
    }
  );

  server.registerTool(
    "datasec_ticketarchiv_status",
    {
      annotations: ann.read(),
      description:
        "Status des Archiv-Jobs (Export Datasec → SharePoint, nur lesend gegen Datasec): Konfiguration (ohne IDs), Fortschritt, Durchsatz, Drosselung, letzter Fehler. " +
        "Steuerung nur über app\\archive.json (enabled=false = anhalten). Admin-Key nötig.",
      inputSchema: {},
    },
    async () => {
      if (!isAdmin(getAuth())) return textResult({ ok: false, error: "Nur mit Admin-Key." }, true);
      return textResult({ ok: true, env: session.env, ...archiveStatus() });
    }
  );
}
