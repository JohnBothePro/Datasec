/**
 * Multi-API-key auth with roles and env restrictions.
 * Per-request identity via AsyncLocalStorage.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatasecEnvName } from "./client.js";

export type KeyRole = "read" | "write" | "admin";

export type KeyEnv = "test" | "prod";

/**
 * Per-user Datasec identity attached to an API key.
 *
 * - `datasecToken`      → one DOKU@WEB authToken used for every env
 * - `datasecTokens`     → separate tokens per env ({ test, prod })
 * - `datasecTokenFile`  → path to a file holding the token (same format as DATASEC_TOKEN_FILE)
 * - `datasecLogin`      → DOKU@WEB login name (display only, never used for auth)
 * - `sharedToken`       → true = this key may fall back to the server-wide token
 *                         even when DATASEC_REQUIRE_USER_TOKEN=true (service/admin keys)
 * - `blockedPostkoerbe` → optional blocklist (postkorb-guard) for keys on the shared token
 */
export interface KeyRecord {
  name: string;
  key: string;
  role: KeyRole;
  envs: KeyEnv[];
  datasecToken?: string;
  datasecTokens?: Partial<Record<KeyEnv, string>>;
  datasecTokenFile?: string;
  datasecLogin?: string;
  datasecConnectedAt?: string;
  sharedToken?: boolean;
  blockedPostkoerbe?: string[];
}

/** Public view — never includes the secret. */
export interface AuthContext {
  name: string;
  role: KeyRole;
  envs: KeyEnv[];
  /** True when the key came from MCP_API_KEY env fallback. */
  fromEnvFallback?: boolean;
  /** DOKU@WEB login this key is connected to (display only). */
  datasecLogin?: string;
  /** Which envs have a personal Datasec token. */
  ownTokenEnvs?: KeyEnv[];
  /** Key may use the server-wide token even when user tokens are required. */
  sharedToken?: boolean;
  /** Postkorb blocklist (postkorb-guard). */
  blockedPostkoerbe?: string[];
}

const VALID_ROLES = new Set<KeyRole>(["read", "write", "admin"]);
const VALID_ENVS = new Set<KeyEnv>(["test", "prod"]);

const als = new AsyncLocalStorage<AuthContext>();

let cachedKeys: KeyRecord[] | null = null;
let cachedKeysPath: string | null = null;
let keysLoadAttempted = false;
let cachedMtimeMs = 0;
let lastCheckAt = 0;
let lastForcedReloadAt = 0;
let skippedEntries: string[] = [];

/** How often the keys file is re-checked for changes (ms). */
const RECHECK_INTERVAL_MS = 2000;
/** Minimum gap between forced reloads triggered by an unknown key (ms). */
const FORCED_RELOAD_GAP_MS = 5000;

function parseBool(v: string | undefined, defaultValue: boolean): boolean {
  if (v === undefined || v === "") return defaultValue;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return defaultValue;
}

/** Candidate paths for keys.json (MCP_KEYS_FILE wins). */
export function keysFileCandidates(): string[] {
  const out: string[] = [];
  const envPath = process.env.MCP_KEYS_FILE?.trim();
  if (envPath) out.push(resolve(envPath));

  // Beside the running app (dist/ → parent, or cwd)
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    out.push(resolve(here, "..", "keys.json"));
    out.push(resolve(here, "keys.json"));
  } catch {
    /* ignore */
  }

  out.push(resolve(process.cwd(), "keys.json"));

  // DATASEC desk / shared paths (Windows + box)
  const desk = process.env.DATASEC_DESK?.trim();
  if (desk) out.push(resolve(desk, "keys.json"));
  out.push(
    resolve("C:\\Users\\j.bothe\\Desktop\\DATASEC\\keys.json"),
    resolve(
      "C:\\Users\\j.bothe\\OneDrive - GAG Immobilien AG\\Desktop\\DATASEC\\keys.json"
    ),
    resolve("/workspace/datasec_shared/keys.json")
  );

  const localApp = process.env.LOCALAPPDATA?.trim();
  if (localApp) {
    out.push(resolve(localApp, "Temp", "datasec_probe", "keys.json"));
  }

  return [...new Set(out.filter(Boolean))];
}

function normalizeRecord(raw: unknown, index: number): KeyRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim() : "";
  const key = typeof o.key === "string" ? o.key.trim() : "";
  const roleRaw = typeof o.role === "string" ? o.role.trim().toLowerCase() : "";
  if (!name || !key) {
    const msg = `Eintrag #${index}: name oder key fehlt`;
    skippedEntries.push(msg);
    console.error(`[datasec-mcp] keys.json entry #${index}: name/key missing — skipped`);
    return null;
  }
  if (!VALID_ROLES.has(roleRaw as KeyRole)) {
    skippedEntries.push(
      `"${name}": role "${roleRaw}" ungültig (erlaubt: read, write, admin)`
    );
    console.error(
      `[datasec-mcp] keys.json entry "${name}": invalid role "${roleRaw}" — skipped`
    );
    return null;
  }
  const envsRaw = Array.isArray(o.envs) ? o.envs : [];
  const envs = envsRaw
    .map((e) => String(e).trim().toLowerCase())
    .filter((e): e is KeyEnv => VALID_ENVS.has(e as KeyEnv));
  if (envs.length === 0) {
    skippedEntries.push(
      `"${name}": envs leer oder ungültig (erlaubt: test, prod)`
    );
    console.error(
      `[datasec-mcp] keys.json entry "${name}": envs empty/invalid — skipped`
    );
    return null;
  }
  const rec: KeyRecord = { name, key, role: roleRaw as KeyRole, envs };

  // Optional per-user Datasec token(s)
  if (typeof o.datasecToken === "string" && o.datasecToken.trim()) {
    rec.datasecToken = o.datasecToken.trim();
  }
  if (o.datasecTokens && typeof o.datasecTokens === "object") {
    const t: Partial<Record<KeyEnv, string>> = {};
    for (const [k, v] of Object.entries(o.datasecTokens as Record<string, unknown>)) {
      const env = k.trim().toLowerCase();
      if (VALID_ENVS.has(env as KeyEnv) && typeof v === "string" && v.trim()) {
        t[env as KeyEnv] = v.trim();
      }
    }
    if (Object.keys(t).length) rec.datasecTokens = t;
  }
  if (typeof o.datasecTokenFile === "string" && o.datasecTokenFile.trim()) {
    rec.datasecTokenFile = o.datasecTokenFile.trim();
  }
  if (typeof o.datasecLogin === "string" && o.datasecLogin.trim()) {
    rec.datasecLogin = o.datasecLogin.trim();
  }
  if (typeof o.datasecConnectedAt === "string" && o.datasecConnectedAt.trim()) {
    rec.datasecConnectedAt = o.datasecConnectedAt.trim();
  }
  if (o.sharedToken === true) rec.sharedToken = true;

  // Optional blockedPostkoerbe: invalid format => whole entry dropped (fail closed)
  if (o.blockedPostkoerbe !== undefined && o.blockedPostkoerbe !== null) {
    const b = o.blockedPostkoerbe;
    if (
      !Array.isArray(b) ||
      b.some((x) => typeof x !== "string" || x.trim() === "")
    ) {
      skippedEntries.push(
        `"${name}": blockedPostkoerbe ungültig (erwartet: Array nichtleerer Strings) – Eintrag verworfen`
      );
      console.error(
        `[datasec-mcp] keys.json entry "${name}": invalid blockedPostkoerbe — skipped (fail closed)`
      );
      return null;
    }
    if (b.length > 0) rec.blockedPostkoerbe = b.map((x) => String(x).trim());
  }
  return rec;
}

/** Read a token from a file: plain token or KEY=value (same as DATASEC_TOKEN_FILE). */
export function readTokenFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8");
    for (const line of raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (line.startsWith("#")) continue;
      if (/^(DATASEC_TOKEN|AUTHTOKEN|TOKEN)\s*=/i.test(line)) {
        return line.split("=", 2)[1]?.trim() || null;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) return line;
    }
    return null;
  } catch {
    return null;
  }
}

/** Envs for which a record has a personal token (no secrets returned). */
export function ownTokenEnvsOf(rec: KeyRecord): KeyEnv[] {
  const out = new Set<KeyEnv>();
  if (rec.datasecToken || rec.datasecTokenFile) {
    for (const e of rec.envs) out.add(e);
  }
  if (rec.datasecTokens) {
    for (const e of Object.keys(rec.datasecTokens) as KeyEnv[]) {
      if (rec.datasecTokens[e]) out.add(e);
    }
  }
  return [...out];
}

/** Personal Datasec token of a key for an env, or null. Never log the result. */
export function userTokenFor(
  name: string | undefined,
  env: KeyEnv | string
): string | null {
  if (!name) return null;
  const rec = loadKeys().find((k) => k.name === name);
  if (!rec) return null;
  const e = env as KeyEnv;
  const perEnv = rec.datasecTokens?.[e];
  if (perEnv) return perEnv;
  if (rec.datasecToken) return rec.datasecToken;
  if (rec.datasecTokenFile) return readTokenFile(resolve(rec.datasecTokenFile));
  return null;
}

/** DATASEC_REQUIRE_USER_TOKEN=true → keys without own token may not use the shared token. */
export function requireUserToken(): boolean {
  return parseBool(process.env.DATASEC_REQUIRE_USER_TOKEN, false);
}

/** May this context fall back to the server-wide Datasec token? */
export function sharedTokenAllowed(ctx?: AuthContext | null): boolean {
  const a = ctx ?? getAuth();
  if (!a) return true; // stdio / local: no HTTP identity
  if (a.fromEnvFallback) return true; // MCP_API_KEY = server owner
  if (!requireUserToken()) return true;
  return a.sharedToken === true;
}

/**
 * Which Datasec identity a request runs under (for status/logging; no secrets).
 */
export function datasecIdentity(
  env: KeyEnv | string,
  ctx?: AuthContext | null
): { source: "own" | "shared" | "none"; login?: string; keyName?: string } {
  const a = ctx ?? getAuth();
  if (!a) return { source: "shared" };
  if (userTokenFor(a.name, env)) {
    return { source: "own", login: a.datasecLogin, keyName: a.name };
  }
  return { source: sharedTokenAllowed(a) ? "shared" : "none", keyName: a.name };
}

/** Error thrown when a key has no personal token and may not use the shared one. */
export function noUserTokenError(ctx: AuthContext, env: string): Error {
  return new Error(
    `Kein persönliches Datasec-Token für Key '${ctx.name}' (Umgebung ${env}). ` +
      "Bitte einmalig das DOKU@WEB-Konto verbinden: Tool datasec_connect_account " +
      "(Login + Passwort) oder die Seite /connect des MCP-Servers aufrufen."
  );
}

function atomicWriteJson(path: string, data: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

/**
 * Store a personal Datasec token for key `name` in keys.json (per env or all envs).
 * Preserves the file's original shape ([…] or { keys: […] }) and unknown fields.
 */
export function setUserToken(
  name: string,
  token: string,
  opts: { env?: KeyEnv | "all"; login?: string } = {}
): { ok: true; path: string } | { ok: false; error: string } {
  loadKeys();
  const path = cachedKeysPath;
  if (!path) return { ok: false, error: "keys.json nicht gefunden – Token kann nicht gespeichert werden." };
  const t = token.trim();
  if (!t) return { ok: false, error: "Leeres Token." };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const wrapped =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      Array.isArray((parsed as { keys?: unknown }).keys);
    const arr = (wrapped
      ? (parsed as { keys: unknown[] }).keys
      : parsed) as Record<string, unknown>[];
    if (!Array.isArray(arr)) return { ok: false, error: "keys.json hat kein Array." };
    const entry = arr.find(
      (e) => e && typeof e === "object" && String(e.name ?? "").trim() === name
    );
    if (!entry) return { ok: false, error: `Key '${name}' nicht in keys.json.` };
    const env = opts.env ?? "all";
    if (env === "all") {
      entry.datasecToken = t;
      delete entry.datasecTokens;
      delete entry.datasecTokenFile;
    } else {
      const cur =
        entry.datasecTokens && typeof entry.datasecTokens === "object"
          ? { ...(entry.datasecTokens as Record<string, string>) }
          : {};
      cur[env] = t;
      entry.datasecTokens = cur;
      delete entry.datasecTokenFile;
    }
    if (opts.login) entry.datasecLogin = opts.login;
    entry.datasecConnectedAt = new Date().toISOString();
    atomicWriteJson(path, parsed);
    reloadKeys();
    return { ok: true, path };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Remove the personal Datasec token(s) of key `name` from keys.json. */
export function clearUserToken(
  name: string
): { ok: true; path: string } | { ok: false; error: string } {
  loadKeys();
  const path = cachedKeysPath;
  if (!path) return { ok: false, error: "keys.json nicht gefunden." };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const wrapped =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      Array.isArray((parsed as { keys?: unknown }).keys);
    const arr = (wrapped
      ? (parsed as { keys: unknown[] }).keys
      : parsed) as Record<string, unknown>[];
    const entry = Array.isArray(arr)
      ? arr.find((e) => e && typeof e === "object" && String(e.name ?? "").trim() === name)
      : undefined;
    if (!entry) return { ok: false, error: `Key '${name}' nicht in keys.json.` };
    delete entry.datasecToken;
    delete entry.datasecTokens;
    delete entry.datasecTokenFile;
    delete entry.datasecLogin;
    delete entry.datasecConnectedAt;
    atomicWriteJson(path, parsed);
    reloadKeys();
    return { ok: true, path };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Overview of all keys and their Datasec identity (no secrets). */
export function listKeyIdentities(): Array<{
  name: string;
  role: KeyRole;
  envs: KeyEnv[];
  datasecLogin: string | null;
  ownTokenEnvs: KeyEnv[];
  sharedToken: boolean;
  connectedAt: string | null;
  blockedPostkoerbe: number;
}> {
  return loadKeys().map((k) => ({
    name: k.name,
    role: k.role,
    envs: [...k.envs],
    datasecLogin: k.datasecLogin ?? null,
    ownTokenEnvs: ownTokenEnvsOf(k),
    sharedToken: k.sharedToken === true,
    connectedAt: k.datasecConnectedAt ?? null,
    blockedPostkoerbe: k.blockedPostkoerbe?.length ?? 0,
  }));
}

function readKeysFromDisk(): {
  records: KeyRecord[];
  path: string;
  mtimeMs: number;
  skipped: string[];
} | null {
  for (const p of keysFileCandidates()) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { keys?: unknown }).keys)
          ? (parsed as { keys: unknown[] }).keys
          : null;
      if (!arr) {
        console.error(`[datasec-mcp] keys file is not an array: ${p}`);
        continue;
      }
      skippedEntries = [];
      const records: KeyRecord[] = [];
      arr.forEach((item, i) => {
        const rec = normalizeRecord(item, i);
        if (rec) records.push(rec);
      });
      return {
        records,
        path: p,
        mtimeMs: statSync(p).mtimeMs,
        skipped: [...skippedEntries],
      };
    } catch (e) {
      console.error(
        `[datasec-mcp] failed to load keys from ${p}: ${
          e instanceof Error ? e.message : String(e)
        }`
      );
    }
  }
  return null;
}

function applyReload(): void {
  const res = readKeysFromDisk();
  lastCheckAt = Date.now();
  if (!res) {
    // Keep previously loaded keys if the file is temporarily unreadable / invalid JSON.
    if (cachedKeys === null) {
      cachedKeys = [];
      cachedKeysPath = null;
    } else {
      console.error(
        "[datasec-mcp] keys reload failed — keeping previously loaded keys"
      );
    }
    return;
  }
  const before = cachedKeys?.length ?? 0;
  cachedKeys = res.records;
  cachedKeysPath = res.path;
  cachedMtimeMs = res.mtimeMs;
  skippedEntries = res.skipped;
  console.error(
    `[datasec-mcp] loaded ${res.records.length} API key(s) from ${res.path}` +
      (res.skipped.length
        ? ` — ${res.skipped.length} Eintrag/Einträge übersprungen: ${res.skipped.join("; ")}`
        : "") +
      (before !== res.records.length && before > 0 ? ` (vorher ${before})` : "")
  );
}

/**
 * Load keys from MCP_KEYS_FILE / default candidates.
 * Auto-reloads when the file changes (checked at most every RECHECK_INTERVAL_MS),
 * so new keys work without restarting the service.
 */
export function loadKeys(): KeyRecord[] {
  const now = Date.now();
  if (!keysLoadAttempted) {
    keysLoadAttempted = true;
    applyReload();
    return cachedKeys ?? [];
  }
  if (now - lastCheckAt >= RECHECK_INTERVAL_MS) {
    lastCheckAt = now;
    if (cachedKeysPath) {
      try {
        const m = statSync(cachedKeysPath).mtimeMs;
        if (m !== cachedMtimeMs) applyReload();
      } catch {
        applyReload();
      }
    } else {
      // no file found earlier — it may have been created since
      applyReload();
    }
  }
  return cachedKeys ?? [];
}

export function reloadKeys(): KeyRecord[] {
  keysLoadAttempted = true;
  applyReload();
  return cachedKeys ?? [];
}

/** Entries of keys.json that were ignored on the last load (with reason, no secrets). */
export function getSkippedKeyEntries(): string[] {
  loadKeys();
  return [...skippedEntries];
}

export function getKeysFilePath(): string | null {
  loadKeys();
  return cachedKeysPath;
}

export function authConfigured(): boolean {
  const keys = loadKeys();
  if (keys.length > 0) return true;
  if (process.env.MCP_API_KEY?.trim()) return true;
  return false;
}

export function allowAnon(): boolean {
  return parseBool(process.env.MCP_ALLOW_ANON, false);
}

function toContext(rec: KeyRecord, fromEnvFallback = false): AuthContext {
  const own = ownTokenEnvsOf(rec);
  return {
    name: rec.name,
    role: rec.role,
    envs: [...rec.envs],
    ...(fromEnvFallback ? { fromEnvFallback: true } : {}),
    ...(rec.datasecLogin ? { datasecLogin: rec.datasecLogin } : {}),
    ...(own.length ? { ownTokenEnvs: own } : {}),
    ...(rec.sharedToken ? { sharedToken: true } : {}),
    ...(rec.blockedPostkoerbe?.length
      ? { blockedPostkoerbe: [...rec.blockedPostkoerbe] }
      : {}),
  };
}

/**
 * Resolve a bearer / x-api-key token to AuthContext.
 * Backward compat: MCP_API_KEY env not present in keys.json → admin [test,prod].
 */
export function resolveKey(token: string | undefined | null): AuthContext | null {
  const t = token?.trim() ?? "";
  if (!t) return null;

  let keys = loadKeys();
  let hit = keys.find((k) => k.key === t);
  if (hit) return toContext(hit);

  // Unknown key: the file may have just been edited — reload (rate-limited) and retry.
  const now = Date.now();
  if (now - lastForcedReloadAt >= FORCED_RELOAD_GAP_MS) {
    lastForcedReloadAt = now;
    keys = reloadKeys();
    hit = keys.find((k) => k.key === t);
    if (hit) return toContext(hit);
  }

  const envKey = process.env.MCP_API_KEY?.trim();
  if (envKey && t === envKey) {
    return toContext(
      {
        name: "MCP_API_KEY",
        key: envKey,
        role: "admin",
        envs: ["test", "prod"],
      },
      true
    );
  }
  return null;
}

/** Extract token from Authorization Bearer or x-api-key header. */
export function extractTokenFromHeaders(headers: {
  authorization?: string;
  "x-api-key"?: string | string[];
}): string | null {
  const auth = headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) {
    const b = auth.slice(7).trim();
    if (b) return b;
  }
  const x = headers["x-api-key"];
  const headerKey = (Array.isArray(x) ? x[0] : x)?.trim() ?? "";
  return headerKey || null;
}

export function runWithAuth<T>(ctx: AuthContext | undefined, fn: () => T): T {
  if (!ctx) return fn();
  return als.run(ctx, fn);
}

export function getAuth(): AuthContext | undefined {
  return als.getStore();
}

export function isAdmin(ctx?: AuthContext | null): boolean {
  const a = ctx ?? getAuth();
  if (!a) {
    // stdio / no HTTP auth — treat as admin for local use
    return true;
  }
  return a.role === "admin";
}

export function canWrite(ctx?: AuthContext | null): boolean {
  const a = ctx ?? getAuth();
  if (!a) {
    // No HTTP auth context (e.g. stdio) — role gate does not apply
    return true;
  }
  return a.role === "write" || a.role === "admin";
}

export function canUseEnv(
  env: DatasecEnvName | string,
  ctx?: AuthContext | null
): boolean {
  const a = ctx ?? getAuth();
  if (!a) return true;
  return a.envs.includes(env as KeyEnv);
}

export function firstAllowedEnv(ctx?: AuthContext | null): DatasecEnvName | null {
  const a = ctx ?? getAuth();
  if (!a || a.envs.length === 0) return null;
  return a.envs[0] as DatasecEnvName;
}

export function assertWrite(ctx?: AuthContext | null): void {
  if (!canWrite(ctx)) {
    const a = ctx ?? getAuth();
    throw new Error(
      `Schreibzugriff verweigert: Rolle '${a?.role ?? "unknown"}' (Key: ${a?.name ?? "?"}) ` +
        "darf keine Write-Tools nutzen."
    );
  }
}

export function assertCanUseEnv(
  env: DatasecEnvName | string,
  ctx?: AuthContext | null
): void {
  if (!canUseEnv(env, ctx)) {
    const a = ctx ?? getAuth();
    throw new Error(
      `Umgebung '${env}' nicht erlaubt für Key '${a?.name ?? "?"}' ` +
        `(erlaubt: ${(a?.envs ?? []).join(", ") || "—"}).`
    );
  }
}

/** Safe public auth summary (no secret). */
export function authPublic(ctx?: AuthContext | null): {
  name: string;
  role: KeyRole;
  envs: KeyEnv[];
  datasecLogin?: string;
  ownTokenEnvs?: KeyEnv[];
  sharedToken?: boolean;
} | null {
  const a = ctx ?? getAuth();
  if (!a) return null;
  return {
    name: a.name,
    role: a.role,
    envs: [...a.envs],
    ...(a.datasecLogin ? { datasecLogin: a.datasecLogin } : {}),
    ...(a.ownTokenEnvs?.length ? { ownTokenEnvs: [...a.ownTokenEnvs] } : {}),
    ...(a.sharedToken ? { sharedToken: true } : {}),
  };
}
