/**
 * One-call mandant inbox for the hourly DataSec-Steuer dashboard.
 * PARTNERID prefix only — street is never a KEYWORD.
 * Delta is client-side: verified ticket filters have no guaranteed date operator.
 */
import type { RestFilter, TicketListResult, TicketSummary } from "../rest.js";
import * as rest from "../rest.js";
import * as soap from "../soap.js";
import type { SoapResult } from "../soap.js";
import {
  CallTracker,
  failEnvelope,
  okEnvelope,
  type HelperEnvelope,
} from "./envelope.js";
import { assertNotStreetKeyword } from "./find-tickets.js";
import { classifyTicket, normalizeChannelToken, readChannel, type WorkBucket } from "./steer-classify.js";
import { mapStatus } from "./topic.js";
import {
  INBOX_MAX_SEARCHES,
  INBOX_PAGE_SIZE_DEFAULT,
  INBOX_PAGE_SIZE_MAX,
  INBOX_PAGES_DEFAULT,
  INBOX_PAGES_MAX,
  bindExplicitEnv,
  fieldOf,
  mandantFromPartner,
  parseCursor,
  parseHistory,
  parseWindowBound,
  partnerPrefix,
  publicHist,
  normalizeMandants,
  steer,
} from "./steer-common.js";

export type DeltaMode = "created" | "updated" | "activity";

export interface InboxDeps {
  searchTickets?: (opts: {
    start?: number;
    max?: number;
    sort?: string;
    dir?: "asc" | "desc";
    filters?: RestFilter[];
    timeoutMs?: number;
  }) => Promise<TicketListResult>;
  getStateHistory?: (from: string, to: string) => Promise<SoapResult>;
}

export interface InboxInput {
  env: unknown;
  mandants?: string[];
  since?: string;
  until?: string;
  status?: string;
  channel?: string;
  bucket?: WorkBucket;
  keyword?: string;
  subjectLike?: string;
  delta?: DeltaMode;
  pageSize?: number;
  pages?: number;
  cursor?: unknown;
  includeHistory?: boolean;
  deps?: InboxDeps;
}

export function buildInboxFilters(opts: {
  mandant: string;
  state?: string;
  keyword?: string;
  subjectLike?: string;
}): RestFilter[] {
  const filters: RestFilter[] = [
    { field: "PARTNERID", op: "like", val: `${partnerPrefix(opts.mandant)}*` },
  ];
  if (opts.state) filters.push({ field: "S.STATE", op: "=", val: opts.state });
  if (opts.keyword) filters.push({ field: "KEYWORD", op: "=", val: opts.keyword });
  if (opts.subjectLike) filters.push({ field: "SUBJECT", op: "like", val: opts.subjectLike });
  return filters;
}

function ticketRec(t: TicketSummary): Record<string, unknown> {
  return t as Record<string, unknown>;
}

function timeOf(t: TicketSummary, key: "create_on" | "update_on"): number | null {
  return parseWindowBound(fieldOf(ticketRec(t), key), "start");
}

function activityMs(t: TicketSummary, mode: DeltaMode): number | null {
  const created = timeOf(t, "create_on");
  const updated = timeOf(t, "update_on");
  if (mode === "created") return created;
  if (mode === "updated") return updated ?? created;
  if (created == null) return updated;
  if (updated == null) return created;
  return Math.max(created, updated);
}

function inWindow(
  t: TicketSummary,
  mode: DeltaMode,
  since: number | null,
  until: number | null
): boolean {
  const ms = activityMs(t, mode);
  if (ms == null) return true;
  if (since != null && ms < since) return false;
  if (until != null && ms > until) return false;
  return true;
}

function pageIsDescending(tickets: TicketSummary[], mode: DeltaMode): boolean {
  let prev: number | null = null;
  for (const t of tickets) {
    const ms = activityMs(t, mode);
    if (ms == null) return false;
    if (prev != null && ms > prev) return false;
    prev = ms;
  }
  return tickets.length > 0;
}

function sortField(mode: DeltaMode): "create_on" | "update_on" {
  return mode === "created" ? "create_on" : "update_on";
}

function emptyCounts(): Record<WorkBucket, number> {
  return {
    offen: 0,
    weiterleitung: 0,
    handwerkerauftrag: 0,
    rueckmeldung_ausstehend: 0,
    anwalt: 0,
    erledigt: 0,
  };
}

export async function loadInbox(input: InboxInput): Promise<HelperEnvelope> {
  const bound = bindExplicitEnv(input.env);
  if (!bound.ok) {
    return failEnvelope(bound.error, { resolution: { streetAsKeyword: false } });
  }

  const tracker = new CallTracker();
  const warnings: string[] = [];
  const { mandants, warnings: mandantWarnings } = normalizeMandants(input.mandants);
  warnings.push(...mandantWarnings);

  let keyword: string | undefined;
  try {
    keyword = assertNotStreetKeyword(input.keyword, "keyword");
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      resolution: { streetAsKeyword: false, env: bound.env },
    });
  }

  const status = mapStatus(input.status);
  if (input.status && !status.matched) {
    warnings.push(
      `Status '${input.status}' ist kein bekanntes Synonym und wird 1:1 an S.STATE gegeben.`
    );
  }
  const serverState =
    status.matched && status.mapped_to.length === 1
      ? status.mapped_to[0]
      : status.matched
        ? undefined
        : input.status?.trim() || undefined;
  if (status.matched && status.mapped_to.length > 1) {
    warnings.push(
      `Status '${input.status}' mappt auf ${JSON.stringify(status.mapped_to)} — Filter clientseitig, kein Fan-out.`
    );
  }
  const allowedStates =
    status.matched && status.mapped_to.length > 1
      ? new Set(status.mapped_to.map((s) => s.toLowerCase()))
      : null;

  const delta: DeltaMode = input.delta ?? "activity";
  const since = parseWindowBound(input.since, "start");
  const until = parseWindowBound(input.until, "end");
  if (input.since && since == null) warnings.push(`since '${input.since}' ist kein lesbares Datum.`);
  if (input.until && until == null) warnings.push(`until '${input.until}' ist kein lesbares Datum.`);

  let pageSize = Math.min(
    Math.max(input.pageSize ?? INBOX_PAGE_SIZE_DEFAULT, 1),
    INBOX_PAGE_SIZE_MAX
  );
  let pages = Math.min(Math.max(input.pages ?? INBOX_PAGES_DEFAULT, 1), INBOX_PAGES_MAX);
  if (mandants.length * pages > INBOX_MAX_SEARCHES) {
    pages = Math.max(1, Math.floor(INBOX_MAX_SEARCHES / mandants.length));
    warnings.push(
      `Such-Deckel ${INBOX_MAX_SEARCHES}: pages auf ${pages} gekürzt. nextCursor für den Rest.`
    );
  }

  const cursor = parseCursor(input.cursor);
  const search = input.deps?.searchTickets ?? rest.searchTickets.bind(rest);
  const prefixes = mandants.map(partnerPrefix);
  warnings.push(
    `Mandant-Prefix-Scope: PARTNERID like ${prefixes.map((p) => `${p}*`).join(", ")} (kein einzelnes Objekt).`
  );

  const wantedChannel = input.channel ? normalizeChannelToken(input.channel) : null;
  if (input.channel && !wantedChannel) {
    warnings.push(
      `Kanal '${input.channel}' ist kein bekannter Eingang (brief, mail, callcenter, anwaltspost, fax, manuell) und wird nicht gefiltert.`
    );
  }

  type PageOut = {
    mandant: string;
    items: TicketSummary[];
    nextStart: number | null;
    pagesFetched: number;
    foreign: number;
  };

  const pageMandant = async (mandant: string): Promise<PageOut> => {
    let start = cursor[mandant] ?? 1;
    const items: TicketSummary[] = [];
    let pagesFetched = 0;
    let nextStart: number | null = null;
    let earlyStopped = false;
    let foreign = 0;

    for (let p = 0; p < pages; p++) {
      const filters = buildInboxFilters({
        mandant,
        state: serverState,
        keyword,
        subjectLike: input.subjectLike,
      });
      const result = await tracker.track(
        "search_tickets",
        () =>
          search({
            start,
            max: pageSize,
            sort: sortField(delta),
            dir: "desc",
            filters,
            timeoutMs: 20_000,
          }),
        `${mandant}@${start}`
      );
      pagesFetched++;
      if (!result.ok) {
        warnings.push(`Mandant ${mandant}: search_tickets ${result.error ?? `HTTP ${result.httpStatus}`}`);
        nextStart = start;
        break;
      }
      const batch = result.tickets;
      const descending = pageIsDescending(batch, delta === "created" ? "created" : delta);
      for (const t of batch) {
        const ms = activityMs(t, delta);
        if (
          delta === "created" &&
          since != null &&
          descending &&
          ms != null &&
          ms < since
        ) {
          earlyStopped = true;
          break;
        }
        const owner = mandantFromPartner(fieldOf(ticketRec(t), "partnerid", "PARTNERID"), mandants);
        if (owner !== mandant) {
          foreign++;
          continue;
        }
        if (!inWindow(t, delta, since, until)) continue;
        if (allowedStates) {
          const st = (fieldOf(ticketRec(t), "state", "STATE") ?? "").toLowerCase();
          if (st && !allowedStates.has(st)) continue;
        }
        items.push(t);
      }
      const pageFull = batch.length >= pageSize;
      const consumed = start + batch.length;
      const moreByTotal = result.total != null ? consumed <= result.total : pageFull;
      if (earlyStopped || !pageFull || !moreByTotal) {
        nextStart = null;
        break;
      }
      start = consumed;
      nextStart = start;
      if (p === pages - 1 && pageFull) {
        nextStart = start;
      }
    }
    if (earlyStopped) nextStart = null;
    return { mandant, items, nextStart, pagesFetched, foreign };
  };

  try {
    const pagesOut = await Promise.all(mandants.map((m) => pageMandant(m)));
    const seen = new Set<string>();
    const items: Array<Record<string, unknown>> = [];
    let undated = 0;
    let channelMissing = 0;
    let foreign = 0;
    const byBucket = emptyCounts();
    const byChannel: Record<string, number> = {};
    const byMandant: Record<string, number> = {};
    const nextCursor: Record<string, number> = {};

    for (const page of pagesOut) {
      foreign += page.foreign;
      if (page.nextStart != null) nextCursor[page.mandant] = page.nextStart;
      byMandant[page.mandant] = 0;
      for (const t of page.items) {
        const nr = fieldOf(ticketRec(t), "ticketnr", "TICKETNR") ?? "";
        const id = fieldOf(ticketRec(t), "ticketid", "TICKETID") ?? "";
        const key = nr || id;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        const classified = classifyTicket(t);
        if (input.bucket && classified.bucket !== input.bucket) continue;
        const ch = readChannel(t);
        if (wantedChannel && ch.channel !== wantedChannel) continue;
        if (activityMs(t, delta) == null) undated++;
        if (!ch.channel) channelMissing++;
        byBucket[classified.bucket]++;
        const channelKey = ch.channel ?? "unbekannt";
        byChannel[channelKey] = (byChannel[channelKey] ?? 0) + 1;
        byMandant[page.mandant] = (byMandant[page.mandant] ?? 0) + 1;
        items.push(
          steer({
            nr: nr || null,
            id: id || null,
            subject: fieldOf(ticketRec(t), "subject", "SUBJECT") ?? null,
            keyword: fieldOf(ticketRec(t), "keyword", "KEYWORD") ?? null,
            state: fieldOf(ticketRec(t), "state", "STATE") ?? null,
            partnerid: fieldOf(ticketRec(t), "partnerid", "PARTNERID") ?? null,
            category: fieldOf(ticketRec(t), "category", "CATEGORY") ?? null,
            mandant: page.mandant,
            channel: ch.channel,
            channelSource: ch.channelSource,
            bucket: classified.bucket,
            bucketReason: classified.bucketReason,
            flags: classified.flags,
            create_on: fieldOf(ticketRec(t), "create_on", "CREATE_ON") ?? null,
            update_on: fieldOf(ticketRec(t), "update_on", "UPDATE_ON") ?? null,
            createdBy: fieldOf(ticketRec(t), "create_by", "CREATE_BY") ?? null,
            updatedBy: fieldOf(ticketRec(t), "update_by", "UPDATE_BY") ?? null,
            postkorb: fieldOf(ticketRec(t), "postkorb", "POSTKORB", "LOGIN") ?? null,
          })
        );
      }
    }

    if (foreign) {
      warnings.push(`${foreign} Treffer ohne passendes PARTNERID-Präfix verworfen.`);
    }
    if (undated) {
      warnings.push(
        `${undated} Tickets ohne lesbares Datum bleiben in der Liste (nicht still verworfen).`
      );
    }
    if (channelMissing) {
      warnings.push(
        "Eingangskanal: kein belegtes Feld (CHANNEL/EINGANG/TICKETSYSTEM/TYPE mit bekanntem Wert) auf mindestens einem Ticket. Kanal bleibt leer — die Ticketliste liefert ihn oft nicht."
      );
    }
    if (items.length > 200) {
      warnings.push("Große Seite. Für den Stundenlauf since setzen oder pageSize/pages verkleinern.");
    }

    const complete = Object.keys(nextCursor).length === 0;
    let historyJoined = 0;
    if (input.includeHistory) {
      const fromMs = since ?? Date.now() - 26 * 60 * 60 * 1000;
      const toMs = until ?? Date.now();
      const fmt = (ms: number) => {
        const d = new Date(ms);
        const p = (n: number) => String(n).padStart(2, "0");
        return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
      };
      const getHist =
        input.deps?.getStateHistory ??
        ((from: string, to: string) => soap.getTicketsStatesHist(from, to, { timeoutMs: 20_000 }));
      const hist = await tracker.track("get_state_history", () => getHist(fmt(fromMs), fmt(toMs)));
      if (!hist.ok) {
        warnings.push(
          `Historie nicht geladen (${hist.errorText ?? "Fehler"}). Liste zeigt nur create_by/update_by. Die Historie-API filtert nicht nach Mandant.`
        );
      } else {
        const parsed = parseHistory(hist.json);
        if (parsed.truncated) {
          warnings.push("Historie-Dump gekürzt (max. 2000 Zeilen). Für ein Ticket datasec_h_dossier nutzen.");
        }
        const byNr = new Map<string, ReturnType<typeof publicHist>[]>();
        const byId = new Map<string, ReturnType<typeof publicHist>[]>();
        for (const ev of parsed.events) {
          const pub = publicHist(ev);
          const push = (map: Map<string, ReturnType<typeof publicHist>[]>, key: string | null) => {
            if (!key) return;
            const arr = map.get(key) ?? [];
            if (arr.length < 20) arr.push(pub);
            map.set(key, arr);
          };
          push(byNr, ev.ticketNr);
          push(byId, ev.ticketId);
        }
        for (const item of items) {
          const byIdHit = typeof item.id === "string" ? byId.get(item.id) : undefined;
          const events =
            byIdHit && byIdHit.length
              ? byIdHit
              : typeof item.nr === "string"
                ? (byNr.get(item.nr) ?? [])
                : [];
          if (events.length) {
            item.history = events.slice(0, 20);
            historyJoined++;
          }
        }
        warnings.push(
          "Historie-API ist ein Zeitraum-Dump aller Tickets, nicht je Mandant. Zugeordnet werden nur Zeilen der aktuellen Seite."
        );
      }
    }

    return okEnvelope(
      steer({
        env: bound.env,
        generatedAt: new Date().toISOString(),
        mandants,
        window: {
          since: input.since ?? null,
          until: input.until ?? null,
          delta,
        },
        counts: {
          scope: complete ? "fetched_window" : "page",
          total: items.length,
          byBucket,
          byChannel,
          byMandant,
        },
        items,
        paging: {
          pageSize,
          pagesRequested: pages,
          complete,
          nextCursor: complete ? null : nextCursor,
        },
        history: {
          included: Boolean(input.includeHistory),
          joined: historyJoined,
          note: input.includeHistory
            ? "Verlauf nur für Tickets dieser Seite. Letzter Bearbeiter steht immer in updatedBy/createdBy."
            : "Ohne includeHistory: letzter Bearbeiter über createdBy/updatedBy. Verlauf je Ticket über datasec_h_dossier.",
        },
      }),
      {
        resolution: {
          env: bound.env,
          streetAsKeyword: false,
          partnerPrefixes: prefixes,
          strategy: "mandant_prefix",
          sort: sortField(delta),
          serverState: serverState ?? null,
          delta,
        },
        warnings,
        raw_calls: tracker.calls,
      }
    );
  } catch (e) {
    return failEnvelope(e instanceof Error ? e.message : String(e), {
      warnings,
      raw_calls: tracker.calls,
      resolution: { env: bound.env, streetAsKeyword: false },
    });
  }
}
