/**
 * Dashboard buckets for DataSec-Steuer.
 * Primary bucket is exclusive; secondary signals stay in flags.
 * Done is decided from the state field only — subject text "erledigt" does not close a ticket.
 * A filled postkorb is a basket, not a forwarding.
 */
import type { TicketSummary } from "../rest.js";
import { foldGerman } from "./normalize.js";
import { fieldOf } from "./steer-common.js";

export const WORK_BUCKETS = [
  "offen",
  "weiterleitung",
  "handwerkerauftrag",
  "rueckmeldung_ausstehend",
  "anwalt",
  "erledigt",
] as const;

export type WorkBucket = (typeof WORK_BUCKETS)[number];

const DONE_STATES = new Set([
  "closed",
  "geschlossen",
  "erledigt",
  "abgeschlossen",
  "done",
  "state_closed",
]);

const CHANNEL_FIELDS = [
  "channel",
  "CHANNEL",
  "eingang",
  "EINGANG",
  "eingangskanal",
  "EINGANGSKANAL",
  "ticketsystem",
  "TICKETSYSTEM",
  "type",
  "TYPE",
];

const CHANNEL_MAP: Record<string, string> = {
  post: "brief",
  brief: "brief",
  letter: "brief",
  schrift: "brief",
  mail: "mail",
  email: "mail",
  fax: "fax",
  phone: "callcenter",
  telefon: "callcenter",
  anruf: "callcenter",
  hotline: "callcenter",
  callcenter: "callcenter",
  anwalt: "anwaltspost",
  anwaltspost: "anwaltspost",
  rechtsanwalt: "anwaltspost",
  manuell: "manuell",
  manual: "manuell",
  ui: "manuell",
};

export function normalizeChannelToken(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const key = foldGerman(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return CHANNEL_MAP[key] ?? null;
}

export function readChannel(ticket: TicketSummary): { channel: string | null; channelSource: string | null } {
  const rec = ticket as Record<string, unknown>;
  for (const key of CHANNEL_FIELDS) {
    const raw = fieldOf(rec, key);
    const channel = normalizeChannelToken(raw);
    if (channel) return { channel, channelSource: key };
  }
  return { channel: null, channelSource: null };
}

function hay(parts: Array<string | undefined>): string {
  return foldGerman(parts.filter(Boolean).join(" ")).toLowerCase();
}

function isDoneState(state: string | undefined): boolean {
  if (!state) return false;
  const s = foldGerman(state).toLowerCase().trim();
  if (DONE_STATES.has(s)) return true;
  if (s.includes("closed")) return true;
  return false;
}

function isWaitState(state: string | undefined): boolean {
  if (!state) return false;
  const s = foldGerman(state).toLowerCase();
  return (
    s.includes("wait") ||
    s.includes("reminder") ||
    s.includes("rueckmeldung") ||
    s.includes("warte")
  );
}

function has(text: string, re: RegExp): boolean {
  return re.test(text);
}

const LAWYER_RE = /\b(anwalt|rechtsanwalt|klage|gericht|anwaltspost)\b/;
const CRAFT_RE = /\b(handwerker|instandhaltung|reparatur|monteur|handwerkerauftrag)\b/;
const FORWARD_RE = /\b(weiterleit\w*|forward\w*|weitergegeben)\b/;
const WAIT_RE = /\b(rueckmeldung|ausstehend|warte auf)\b/;

export interface Classification {
  bucket: WorkBucket;
  bucketReason: string;
  flags: WorkBucket[];
}

export function classifyTicket(ticket: TicketSummary): Classification {
  const state = fieldOf(ticket as Record<string, unknown>, "state", "STATE");
  const text = hay([
    fieldOf(ticket as Record<string, unknown>, "keyword", "KEYWORD"),
    fieldOf(ticket as Record<string, unknown>, "subject", "SUBJECT"),
    fieldOf(ticket as Record<string, unknown>, "category", "CATEGORY"),
  ]);
  const stateText = hay([state]);

  const signals: Array<{ bucket: WorkBucket; reason: string }> = [];
  if (has(text, LAWYER_RE)) signals.push({ bucket: "anwalt", reason: "Schlagwort/Betreff/Kategorie enthält Anwalt/Klage/Gericht" });
  if (has(text, CRAFT_RE)) {
    signals.push({
      bucket: "handwerkerauftrag",
      reason: "Schlagwort/Betreff/Kategorie enthält Handwerker/Reparatur/Instandhaltung",
    });
  }
  if (has(stateText, FORWARD_RE) || has(text, FORWARD_RE)) {
    signals.push({ bucket: "weiterleitung", reason: "Status oder Text enthält Weiterleitung" });
  }
  if (isWaitState(state) || has(text, WAIT_RE)) {
    signals.push({
      bucket: "rueckmeldung_ausstehend",
      reason: isWaitState(state)
        ? `Status '${state}' wirkt wie Warten/Erinnerung`
        : "Text enthält Rückmeldung/ausstehend",
    });
  }

  if (isDoneState(state)) {
    return {
      bucket: "erledigt",
      bucketReason: `Status '${state}' ist geschlossen`,
      flags: signals.map((s) => s.bucket),
    };
  }

  const primary = signals[0];
  if (!primary) {
    return { bucket: "offen", bucketReason: "Kein Schließ-, Anwalt-, Handwerker-, Weiterleitungs- oder Wartesignal", flags: [] };
  }
  return {
    bucket: primary.bucket,
    bucketReason: primary.reason,
    flags: signals.slice(1).map((s) => s.bucket),
  };
}
