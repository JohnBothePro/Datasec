/**
 * Handwerker orders inside the mandant inbox.
 * Deadline and craftsman name are read from known fields or note lines.
 * They are never invented. Overdue/escalation only exist when a deadline was found.
 */
import type { SoapResult } from "../soap.js";
import * as soap from "../soap.js";
import {
  CallTracker,
  envelopeData,
  okEnvelope,
  type HelperEnvelope,
} from "./envelope.js";
import { foldGerman } from "./normalize.js";
import { loadInbox, type InboxDeps, type InboxInput } from "./steer-inbox.js";
import { parseDatasecTime, parseNotes, steer } from "./steer-common.js";

export const REMINDER_AFTER_DAYS = 2;
export const ESCALATION_AFTER_DAYS = 7;

const FRIST_FIELDS = ["FRIST", "DEADLINE", "REMINDERDATE", "FAELLIG", "FAELLIGKEIT", "DUEDATE"];
const NAME_FIELDS = ["HANDWERKER", "FIRMA", "CRAFTSMAN", "MONTEUR"];
const FRIST_RE =
  /(?:frist|faellig|faelligkeit|termin|deadline)\s*[:\-]?\s*(\d{1,2}\.\d{1,2}\.\d{2,4}|\d{4}-\d{2}-\d{2})/i;
const NAME_RE = /(?:handwerker|firma|monteur)\s*[:\-]\s*([^\n,;]{2,80})/i;
const DONE_NOTE_RE = /(?:erledigungsbest|ausgefuehrt|ausgeführt|fertiggestellt|abgenommen)/i;
const FEEDBACK_RE = /(?:rueckmeldung|zurueckgemeldet|zurückgemeldet|status vom handwerker)/i;

export interface CraftSignals {
  handwerker: string | null;
  handwerkerSource: "field" | "note" | null;
  frist: string | null;
  fristSource: "field" | "note" | null;
  erledigungsbestaetigung: boolean;
  bestaetigungSource: "state" | "note" | null;
  overdue: boolean;
  overdueDays: number | null;
  escalation: "erinnerung" | "eskalation" | null;
  rueckmeldungen: Array<{ at: string | null; by: string | null; text: string }>;
}

function fieldFromRecord(row: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const found = Object.keys(row).find((rk) => rk.toLowerCase() === key.toLowerCase());
    if (found && row[found] != null && String(row[found]).trim()) return String(row[found]).trim();
  }
  return undefined;
}

export function extractCraftSignals(
  ticket: Record<string, unknown>,
  notes: Array<{ at: string | null; by: string | null; text: string }>,
  nowMs: number
): CraftSignals {
  const nameField = fieldFromRecord(ticket, NAME_FIELDS);
  const fristField = fieldFromRecord(ticket, FRIST_FIELDS);
  const blob = notes.map((n) => n.text).join("\n");
  const nameNote = blob.match(NAME_RE)?.[1]?.trim();
  const fristNote = blob.match(FRIST_RE)?.[1]?.trim();
  const state = String(ticket.state ?? ticket.STATE ?? "");
  const stateDone = foldGerman(state).toLowerCase().includes("closed") ||
    ["erledigt", "geschlossen", "closed", "abgeschlossen"].includes(foldGerman(state).toLowerCase().trim());
  const noteDone = DONE_NOTE_RE.test(foldGerman(blob).toLowerCase()) || /ausgeführt|abgenommen/i.test(blob);
  const erledigt = stateDone || noteDone;
  const fristRaw = fristField ?? fristNote ?? null;
  const fristMs = fristRaw ? parseDatasecTime(fristRaw) : null;
  const overdue = Boolean(fristMs != null && fristMs < nowMs && !erledigt);
  const overdueDays =
    overdue && fristMs != null ? Math.floor((nowMs - fristMs) / (24 * 60 * 60 * 1000)) : null;
  let escalation: CraftSignals["escalation"] = null;
  if (overdueDays != null && overdueDays >= ESCALATION_AFTER_DAYS) escalation = "eskalation";
  else if (overdueDays != null && overdueDays >= REMINDER_AFTER_DAYS) escalation = "erinnerung";

  const rueckmeldungen = notes
    .filter((n) => FEEDBACK_RE.test(foldGerman(n.text).toLowerCase()) || /rückmeldung|zurückgemeldet/i.test(n.text))
    .slice(0, 5);

  return {
    handwerker: nameField ?? nameNote ?? null,
    handwerkerSource: nameField ? "field" : nameNote ? "note" : null,
    frist: fristRaw,
    fristSource: fristField ? "field" : fristNote ? "note" : null,
    erledigungsbestaetigung: erledigt,
    bestaetigungSource: stateDone ? "state" : noteDone ? "note" : null,
    overdue,
    overdueDays,
    escalation,
    rueckmeldungen,
  };
}

export interface CraftsmanDeps extends InboxDeps {
  getNotes?: (ticketnr: string) => Promise<SoapResult>;
}

export interface CraftsmanInput extends Omit<InboxInput, "bucket" | "deps"> {
  noteScan?: number;
  now?: Date;
  deps?: CraftsmanDeps;
}

export async function loadCraftsman(input: CraftsmanInput): Promise<HelperEnvelope> {
  const inbox = await loadInbox({
    ...input,
    bucket: "handwerkerauftrag",
    deps: input.deps,
  });
  if (!inbox.ok || !inbox.data) return inbox;

  const data = envelopeData<{
    items?: Array<Record<string, unknown>>;
    paging?: unknown;
    mandants?: string[];
    window?: unknown;
    env?: string;
  }>(inbox);
  const items = data?.items ?? [];
  const scan = Math.min(Math.max(input.noteScan ?? 8, 0), 8);
  const warnings = [...(inbox.warnings ?? [])];
  const tracker = new CallTracker();
  if (inbox.raw_calls) tracker.calls.push(...inbox.raw_calls);

  const getNotes =
    input.deps?.getNotes ?? ((nr: string) => soap.getTicketNotes(nr, "", { timeoutMs: 15_000 }));
  const nowMs = (input.now ?? new Date()).getTime();
  let missingFrist = 0;
  const enriched: Array<Record<string, unknown>> = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let notes: Array<{ at: string | null; by: string | null; text: string }> = [];
    if (i < scan && typeof item.nr === "string" && item.nr) {
      try {
        const res = await tracker.track("get_notes", () => getNotes(item.nr as string), item.nr as string);
        if (res.ok) notes = parseNotes(res.json, res.returnText, 10, 800);
        else warnings.push(`Notizen ${item.nr}: ${res.errorText ?? "Fehler"}`);
      } catch (e) {
        warnings.push(`Notizen ${item.nr}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const signals = extractCraftSignals(item, notes, nowMs);
    if (!signals.frist) missingFrist++;
    enriched.push(steer({ ...item, ...signals, shape: "steer" }));
  }

  if (items.length > scan) {
    warnings.push(
      `Notizen nur für die ersten ${scan} Handwerker-Tickets dieser Seite. Rest ohne Frist aus Notizen.`
    );
  }
  if (missingFrist) {
    warnings.push(
      `${missingFrist} Aufträge ohne Frist. Die Ticket-API hat kein verlässliches Frist-Feld; Frist nur aus FRIST/DEADLINE/REMINDERDATE/FAELLIG oder einer Notiz "Frist: …". Nichts wird geschätzt.`
    );
  }
  warnings.push(
    "Handwerkerauftrag nur bei explizitem Signal (Handwerker/Reparatur/Instandhaltung/Monteur) in Schlagwort, Betreff oder Kategorie. Reine Mängel bleiben 'offen'."
  );

  return okEnvelope(
    steer({
      env: data?.env ?? input.env,
      mandants: data?.mandants ?? [],
      window: data?.window ?? null,
      total: enriched.length,
      orders: enriched,
      paging: data?.paging ?? null,
      thresholds: {
        erinnerungTage: REMINDER_AFTER_DAYS,
        eskalationTage: ESCALATION_AFTER_DAYS,
      },
    }),
    {
      resolution: {
        ...(inbox.resolution ?? {}),
        streetAsKeyword: false,
        bucket: "handwerkerauftrag",
      },
      warnings,
      raw_calls: tracker.calls,
    }
  );
}
