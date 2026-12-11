/**
 * Postkorb-Sperre pro API-Key (keys.json: blockedPostkoerbe).
 * Generisch: aktiv nur für Keys mit nichtleerer Sperrliste, alle anderen unverändert.
 * Fail closed: gesperrter ODER nicht bestimmbarer Postkorb => Ticket wird nicht geliefert.
 *
 * Zweite Schutzschicht neben dem persönlichen Datasec-Token (identity-tools):
 * sinnvoll für Keys, die (noch) mit dem Server-Token arbeiten.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAuth, type AuthContext } from "./auth.js";
import * as rest from "./rest.js";

export const DENY_MESSAGE = "Zugriff auf dieses Ticket ist für diesen Key gesperrt.";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, g: string) => {
    try {
      if (g[0] === "#") {
        const cp =
          g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
      }
    } catch {
      return m;
    }
    return NAMED_ENTITIES[g] ?? m;
  });
}

/** Entities dekodieren, trim, lowercase, ae/oe/ue/ss, -/_/Mehrfach-Leerzeichen => ein Leerzeichen. */
export function normalizePostkorb(s: string): string {
  return decodeEntities(String(s))
    .trim()
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[-_\s]+/g, " ")
    .trim();
}

export function blockedSet(auth: AuthContext | undefined): Set<string> | null {
  const list = auth?.blockedPostkoerbe;
  if (!list || list.length === 0) return null;
  return new Set(list.map(normalizePostkorb));
}

/** true = gesperrt oder unbestimmbar (fail closed). */
export function isPostkorbBlocked(
  values: Array<string | undefined>,
  blocked: Set<string>
): boolean {
  const present = values.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  if (present.length === 0) return true;
  return present.some((v) => blocked.has(normalizePostkorb(v)));
}

function vals(t: rest.TicketSummary | null | undefined): string[] {
  if (!t) return [];
  return [t.postkorb, t.ticketmailbox].filter(
    (v): v is string => !!v && v.trim() !== ""
  );
}

async function batch(field: "TICKETID" | "TICKETNR", ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 15) {
    const chunk = ids.slice(i, i + 15);
    const r = await rest.searchTickets({
      start: 1,
      max: chunk.length,
      filters: chunk.map((id, j) => ({
        field,
        op: "=",
        val: id,
        con: j < chunk.length - 1 ? ("OR" as const) : undefined,
      })),
    });
    if (!r.ok) continue;
    for (const t of r.tickets) {
      const k = field === "TICKETID" ? t.ticketid : t.ticketnr;
      if (k) out.set(k, vals(t));
    }
  }
  return out;
}

export interface GuardDeps {
  /** Postkorb-Werte zu ticketnr; null = Fehler/unbekannt */
  byNr(ticketnr: string): Promise<string[] | null>;
  byId(ticketid: string): Promise<string[] | null>;
  /** Batch: ticketid -> Postkorb-Werte (fehlende Ids nicht enthalten) */
  batchByIds(ids: string[]): Promise<Map<string, string[]>>;
  batchByNrs(nrs: string[]): Promise<Map<string, string[]>>;
}

const defaultDeps: GuardDeps = {
  async byNr(nr) {
    const r = await rest.getTicketByNr(nr);
    if (!r.ok || !r.ticket) return null;
    return [
      ...vals(r.ticket),
      ...(r.listMeta?.tickets ?? []).filter((t) => t.ticketnr === nr).flatMap(vals),
    ];
  },
  async byId(id) {
    const r = await rest.getTicketDetail(id);
    if (!r.ok || !r.ticket) return null;
    return vals(r.ticket);
  },
  batchByIds: (ids) => batch("TICKETID", ids),
  batchByNrs: (nrs) => batch("TICKETNR", nrs),
};

let deps: GuardDeps = defaultDeps;

export function _setGuardDeps(d: GuardDeps | null): void {
  deps = d ?? defaultDeps;
}

function logDeny(key: string, ticket: string, reason: string): void {
  console.error(
    `[datasec-mcp] postkorb-guard DENY key=${key} ticket=${ticket || "-"} reason=${reason}`
  );
}

// ── Pre-Check (Tools mit Ticket-Parametern) ─────────────────────────
const TICKET_TYPES = new Set(["TICKETANLAGEN", "TICKETARCHIV", "ATTACHMENTS"]);
const NR_PARAMS = ["ticketnr", "linkTicketNr", "masterNr"] as const;
const NR_RE = /\b\d{1,3}-\d{6}-[A-Za-z]\d{3,6}\b/g;

function splitList(v: string): string[] {
  return v.split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
}

export function extractTicketRefs(args: Record<string, unknown>): {
  nrs: string[];
  ids: string[];
} {
  const nrs: string[] = [];
  const ids: string[] = [];
  for (const p of NR_PARAMS) {
    const v = args[p];
    if (typeof v === "string" && v.trim()) nrs.push(v.trim());
  }
  if (typeof args.ticketid === "string" && args.ticketid.trim()) ids.push(args.ticketid.trim());
  if (typeof args.ticketids === "string") nrs.push(...splitList(args.ticketids));
  // TICKETID-Filter bei Dokument-Suchen
  if (Array.isArray(args.filters)) {
    for (const f of args.filters as Array<Record<string, unknown>>) {
      if (String(f?.field ?? "").toUpperCase() === "TICKETID" && typeof f.val === "string")
        ids.push(f.val.trim());
      if (String(f?.field ?? "").toUpperCase() === "TICKETNR" && typeof f.val === "string")
        nrs.push(f.val.trim());
    }
  }
  return { nrs: [...new Set(nrs)], ids: [...new Set(ids)] };
}

/** Liefert Ablehnungsgrund oder null (erlaubt). */
export async function precheck(
  toolName: string,
  args: Record<string, unknown>,
  blocked: Set<string>
): Promise<string | null> {
  const docType =
    typeof args.documentType === "string" ? args.documentType.trim().toUpperCase() : "";
  const ticketDocType = TICKET_TYPES.has(docType);
  const refs = extractTicketRefs(args);
  if (toolName === "datasec_h_ask" && typeof args.text === "string") {
    refs.nrs.push(...(args.text.match(NR_RE) ?? []));
  }
  // (c) nicht sicher prüfbar => ablehnen
  if (toolName === "datasec_get_document" && ticketDocType) return "ticket_dokument_get";
  if (
    (toolName === "datasec_search_by_document_type" || toolName === "datasec_search_in_process") &&
    ticketDocType &&
    refs.ids.length === 0
  )
    return "ticket_dokumente_ohne_ticketid";
  if (
    toolName === "datasec_h_find_documents" &&
    ticketDocType &&
    refs.nrs.length === 0 &&
    refs.ids.length === 0
  )
    return "ticket_dokumente_ohne_ticket";
  if (toolName === "datasec_get_state_history" && refs.ids.length === 0) return "history_ohne_ticketid";
  if (toolName === "datasec_get_latest_chat_messages" && refs.nrs.length === 0) return "chat_ohne_ticketnr";
  // Deeplinks mit Ticketbezug: nicht prüfbar => ablehnen
  if (toolName.startsWith("datasec_build_deeplink_")) {
    for (const rec of [args.searchParams, args.extraParams]) {
      if (rec && typeof rec === "object") {
        for (const [k, v] of Object.entries(rec as Record<string, unknown>)) {
          if (/ticket/i.test(k) || /ticket/i.test(String(v))) return "deeplink_ticketbezug";
        }
      }
    }
  }
  // get_document per TICKETID-Index
  if (
    toolName === "datasec_get_document" &&
    String(args.indexField ?? "").toUpperCase() === "TICKETID" &&
    typeof args.indexValue === "string"
  ) {
    refs.ids.push(args.indexValue.trim());
  }
  for (const nr of [...new Set(refs.nrs)]) {
    const v = await deps.byNr(nr).catch(() => null);
    if (!v || isPostkorbBlocked(v, blocked)) return `ticketnr=${nr}`;
  }
  for (const id of refs.ids) {
    const v = await deps.byId(id).catch(() => null);
    if (!v || isPostkorbBlocked(v, blocked)) return `ticketid=${id}`;
  }
  return null;
}

type Rec = Record<string, unknown>;

function str(o: Rec, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

export function isTicketRecord(o: unknown): o is Rec {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const r = o as Rec;
  if (str(r, "ticketid") || str(r, "ticketnr")) return true;
  return !!str(r, "nr") && !!(str(r, "id") || str(r, "subject") || str(r, "state") || str(r, "keyword"));
}

function collectRecords(v: unknown, out: Rec[]): void {
  if (Array.isArray(v)) return v.forEach((x) => collectRecords(x, out));
  if (!v || typeof v !== "object") return;
  if (isTicketRecord(v)) out.push(v);
  for (const x of Object.values(v as Rec)) collectRecords(x, out);
}

export async function filterTicketData(
  data: unknown,
  blocked: Set<string>
): Promise<{ data: unknown; removed: number }> {
  const recs: Rec[] = [];
  collectRecords(data, recs);
  // Postkorb je Record: direkt oder per Batch-Lookup
  const needIds = new Set<string>();
  const needNrs = new Set<string>();
  const direct = new Map<Rec, string[]>();
  for (const r of recs) {
    const v = [str(r, "postkorb"), str(r, "ticketmailbox")].filter((x): x is string => !!x);
    if (v.length) direct.set(r, v);
    else {
      const id = str(r, "ticketid", "id");
      const nr = str(r, "ticketnr", "nr");
      if (id) needIds.add(id);
      else if (nr) needNrs.add(nr);
    }
  }
  const byId = needIds.size
    ? await deps.batchByIds([...needIds]).catch(() => new Map<string, string[]>())
    : new Map<string, string[]>();
  const byNr = needNrs.size
    ? await deps.batchByNrs([...needNrs]).catch(() => new Map<string, string[]>())
    : new Map<string, string[]>();
  const blockedRec = new Set<Rec>();
  for (const r of recs) {
    let v = direct.get(r);
    if (!v) {
      const id = str(r, "ticketid", "id");
      const nr = str(r, "ticketnr", "nr");
      v = id ? byId.get(id) : nr ? byNr.get(nr) : undefined;
    }
    if (isPostkorbBlocked(v ?? [], blocked)) blockedRec.add(r);
  }
  if (blockedRec.size === 0) return { data, removed: 0 };
  let removed = 0;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const kept: unknown[] = [];
      for (const x of v) {
        if (x && typeof x === "object" && blockedRec.has(x as Rec)) removed++;
        else kept.push(walk(x));
      }
      return kept;
    }
    if (!v || typeof v !== "object") return v;
    const o = v as Rec;
    const out: Rec = {};
    let droppedHere = false;
    for (const [k, x] of Object.entries(o)) {
      if (x && typeof x === "object" && !Array.isArray(x) && blockedRec.has(x as Rec)) {
        out[k] = null;
        removed++;
        droppedHere = true;
      } else {
        out[k] = walk(x);
        if (Array.isArray(x) && Array.isArray(out[k]) && (out[k] as unknown[]).length !== x.length)
          droppedHere = true;
      }
    }
    if (droppedHere) {
      if ("total" in out) out.total = null;
      if ("count" in out) out.count = null;
    }
    return out;
  };
  return { data: walk(data), removed };
}

type ToolResult = {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
  [k: string]: unknown;
};

function denyResult(msg: string): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: msg }, null, 2) }],
    isError: true,
  };
}

export async function filterToolResult(
  res: ToolResult,
  blocked: Set<string>,
  keyName: string
): Promise<ToolResult> {
  if (!res || res.isError || !Array.isArray(res.content)) return res;
  const content: ToolResult["content"] = [];
  let totalRemoved = 0;
  let hintDone = false;
  for (const c of res.content) {
    if (c.type !== "text" || typeof c.text !== "string") {
      content.push(c);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(c.text);
    } catch {
      content.push(c); // kein JSON => keine Ticketstruktur erkennbar
      continue;
    }
    const { data, removed } = await filterTicketData(parsed, blocked);
    if (removed === 0) {
      content.push(c);
      continue;
    }
    totalRemoved += removed;
    const d = data;
    if (d && typeof d === "object" && !Array.isArray(d) && !hintDone) {
      (d as Rec).postkorb_hinweis = `${removed} Treffer aus gesperrten Postkörben ausgeblendet`;
      hintDone = true;
    }
    content.push({ ...c, text: JSON.stringify(d, null, 2) });
  }
  if (totalRemoved > 0) logDeny(keyName, "", `ergebnis_gefiltert n=${totalRemoved}`);
  return { ...res, content };
}

// ── Zentraler Wrapper ───────────────────────────────────────────────
type AnyHandler = (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult> | ToolResult;

export function withPostkorbGuard(server: McpServer): void {
  const orig = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (
    ...regArgs: unknown[]
  ) => {
    const [name, config, cb] = regArgs as [string, unknown, AnyHandler];
    const handler = cb;
    const wrapped: AnyHandler = async (args, extra) => {
      const auth = getAuth();
      const blocked = blockedSet(auth);
      if (!blocked || !auth) return handler(args, extra);
      const toolName = String(name);
      let a: Record<string, unknown> = args ?? {};
      // Kein Debug/Raw-XML für Keys mit Sperrliste (Rohdaten wären ungefiltert)
      if ("debug" in a && a.debug) a = { ...a, debug: false };
      try {
        const reason = await precheck(toolName, a, blocked);
        if (reason) {
          logDeny(auth.name, "", `${toolName} ${reason}`);
          return denyResult(DENY_MESSAGE);
        }
      } catch {
        logDeny(auth.name, "", `${toolName} pruefung_fehlgeschlagen`);
        return denyResult(DENY_MESSAGE);
      }
      const res = await handler(a, extra);
      try {
        return await filterToolResult(res, blocked, auth.name);
      } catch {
        logDeny(auth.name, "", `${toolName} filter_fehlgeschlagen`);
        return denyResult(DENY_MESSAGE);
      }
    };
    return orig(name, config, wrapped);
  };
}
