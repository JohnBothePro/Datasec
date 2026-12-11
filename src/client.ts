/**
 * Datasec session config: env bases, token loading (never log raw token).
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  datasecIdentity,
  getAuth,
  noUserTokenError,
  sharedTokenAllowed,
  userTokenFor,
} from "./auth.js";

export type DatasecEnvName = "test" | "prod";

export const BASES = {
  test: {
    rest: "https://dokuwebintegration-saml-0032.datasec.de/api/dokuweb/",
    soap: "https://dokuwebintegration-saml-0032.datasec.de/api/webservices/Tickets.cfc",
    ui: "https://dokuwebintegration-saml-0032.datasec.de/",
  },
  prod: {
    rest: "https://dokuweb-saml-0032.datasec.de/api/dokuweb/",
    soap: "https://dokuweb-saml-0032.datasec.de/api/webservices/Tickets.cfc",
    ui: "https://dokuweb-saml-0032.datasec.de/",
  },
} as const;

const DEFAULT_TOKEN_CANDIDATES = [
  "/workspace/datasec_shared/datasec_token.env",
  process.env.DATASEC_TOKEN_FILE,
  // Windows probe path (when running on John's PC)
  "C:\\Users\\j.bothe\\AppData\\Local\\Temp\\datasec_probe\\datasec_token.env",
].filter(Boolean) as string[];

function parseBool(v: string | undefined, defaultValue: boolean): boolean {
  if (v === undefined || v === "") return defaultValue;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return defaultValue;
}

function parseEnvName(v: string | undefined): DatasecEnvName {
  const s = (v ?? "test").trim().toLowerCase();
  if (s === "prod" || s === "production" || s === "live") return "prod";
  return "test";
}

function loadTokenFromFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8");
    // Support plain token OR KEY=value
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith("#")) continue;
      if (/^(DATASEC_TOKEN|AUTHTOKEN|TOKEN)\s*=/i.test(line)) {
        return line.split("=", 2)[1]?.trim() ?? null;
      }
      // plain token line
      if (!line.includes("=") || !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) {
        return line.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface DatasecSession {
  env: DatasecEnvName;
  writesEnabled: boolean;
  requireConfirm: boolean;
  /** True if a non-empty token is loaded (value never exposed). */
  tokenLoaded: boolean;
  tokenSource: "env" | "file" | "none";
  tokenFile?: string;
  restBase: string;
  soapEndpoint: string;
  uiBase: string;
  /** Internal — never log or serialize. */
  getToken(): string;
}

class SessionImpl implements DatasecSession {
  env: DatasecEnvName;
  writesEnabled: boolean;
  requireConfirm: boolean;
  private _token: string | null = null;
  tokenSource: "env" | "file" | "none" = "none";
  tokenFile?: string;

  constructor() {
    this.env = parseEnvName(process.env.DATASEC_ENV);
    // John: writes default true
    this.writesEnabled = parseBool(process.env.DATASEC_WRITES_ENABLED, true);
    this.requireConfirm = parseBool(process.env.DATASEC_REQUIRE_CONFIRM, true);
    this.reloadToken();
  }

  get tokenLoaded(): boolean {
    return Boolean(this._token && this._token.length > 0);
  }

  get restBase(): string {
    return BASES[this.env].rest;
  }

  get soapEndpoint(): string {
    return BASES[this.env].soap;
  }

  get uiBase(): string {
    return BASES[this.env].ui;
  }

  /**
   * Token for the CURRENT request:
   * 1. personal token of the authenticated API key (keys.json) for the active env
   * 2. otherwise the server-wide token — only if the key may use it
   *    (DATASEC_REQUIRE_USER_TOKEN=false, or sharedToken:true on the key)
   */
  getToken(): string {
    const auth = getAuth();
    if (auth) {
      const own = userTokenFor(auth.name, this.env);
      if (own) return own;
      if (!sharedTokenAllowed(auth)) throw noUserTokenError(auth, this.env);
    }
    return this.getSharedToken();
  }

  /** Server-wide token (DATASEC_TOKEN / DATASEC_TOKEN_FILE), ignoring request identity. */
  getSharedToken(): string {
    if (!this._token) {
      throw new Error(
        "Datasec-Token nicht geladen. Setze DATASEC_TOKEN_FILE oder DATASEC_TOKEN. " +
          "Hinweis: Token-Datei z. B. /workspace/datasec_shared/datasec_token.env"
      );
    }
    return this._token;
  }

  reloadToken(): void {
    this._token = null;
    this.tokenSource = "none";
    this.tokenFile = undefined;

    const fromEnv = process.env.DATASEC_TOKEN?.trim();
    if (fromEnv) {
      this._token = fromEnv;
      this.tokenSource = "env";
      return;
    }

    const preferred = process.env.DATASEC_TOKEN_FILE?.trim();
    const candidates = preferred
      ? [preferred, ...DEFAULT_TOKEN_CANDIDATES.filter((p) => p !== preferred)]
      : DEFAULT_TOKEN_CANDIDATES;

    for (const p of candidates) {
      const abs = resolve(p);
      const t = loadTokenFromFile(abs);
      if (t) {
        this._token = t;
        this.tokenSource = "file";
        this.tokenFile = abs;
        return;
      }
    }
  }

  setEnv(env: DatasecEnvName): void {
    this.env = env;
  }

  status(): Record<string, unknown> {
    return {
      env: this.env,
      writesEnabled: this.writesEnabled,
      requireConfirm: this.requireConfirm,
      tokenLoaded: this.tokenLoaded,
      tokenSource: this.tokenSource,
      tokenFile: this.tokenFile ?? null,
      restBase: this.restBase,
      soapEndpoint: this.soapEndpoint,
      uiBase: this.uiBase,
      datasecIdentity: datasecIdentity(this.env),
      note:
        "Datasec ist nur aus dem Firmennetz / VPN (Johns PC) erreichbar. " +
        "Roh-Token wird nie ausgegeben.",
    };
  }
}

/**
 * Obtain a DOKU@WEB authToken for a user (API-Doku V1.7, Kap. 2.4):
 * GET {restBase}auth/token with HTTP Basic auth. The token encodes login+password
 * and stays valid until the password changes. The password is never stored.
 */
export async function fetchDatasecToken(
  env: DatasecEnvName,
  login: string,
  password: string,
  opts: { restBase?: string } = {}
): Promise<{ ok: true; token: string } | { ok: false; error: string; httpStatus?: number }> {
  const l = login.trim();
  if (!l || !password) return { ok: false, error: "Login und Passwort erforderlich." };
  const url = `${opts.restBase ?? BASES[env].rest}auth/token`;
  const basic = Buffer.from(`${l}:${password}`, "utf8").toString("base64");
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Basic ${basic}`, Accept: "application/json, text/plain, */*" },
      signal: AbortSignal.timeout(20_000),
    });
    const text = (await res.text()).trim();
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "DOKU@WEB: Login oder Passwort falsch (401/403).", httpStatus: res.status };
    }
    if (!res.ok) {
      return { ok: false, error: `DOKU@WEB auth/token HTTP ${res.status}`, httpStatus: res.status };
    }
    let token = text;
    // Some installations wrap the token in JSON
    if (text.startsWith("{") || text.startsWith("\"")) {
      try {
        const j = JSON.parse(text) as unknown;
        if (typeof j === "string") token = j;
        else if (j && typeof j === "object") {
          const o = j as Record<string, unknown>;
          const cand = o.authtoken ?? o.authToken ?? o.token ?? o.TOKEN ?? o.AUTHTOKEN;
          if (typeof cand === "string") token = cand;
        }
      } catch {
        /* keep raw text */
      }
    }
    token = token.replace(/^["']|["']$/g, "").trim();
    if (!token || /\s|</.test(token) || token.length < 16) {
      return { ok: false, error: "DOKU@WEB lieferte kein gültiges Token (unerwartete Antwort)." };
    }
    return { ok: true, token };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `Datasec nicht erreichbar (VPN/Firmennetz?): ${msg}` };
  }
}

/** Singleton session for this process. */
export const session = new SessionImpl();

/** Redact token from any string before returning to clients/logs. */
export function redactSecrets(text: string, token?: string): string {
  let out = text;
  const candidates = new Set<string>();
  if (token) candidates.add(token);
  try {
    candidates.add(session.getToken());
  } catch {
    /* no token for this identity — nothing to redact */
  }
  if (session.tokenLoaded) candidates.add(session.getSharedToken());
  for (const t of candidates) {
    if (t) out = out.split(t).join("<TOKEN>");
  }
  // also scrub query/body patterns
  out = out.replace(/([?&]authtoken=)[^&\s"']+/gi, "$1<TOKEN>");
  out = out.replace(/(<dw:authToken>)[^<]+(<\/dw:authToken>)/gi, "$1<TOKEN>$2");
  return out;
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Known SOAP sNewState codes (see soap/STATES.md). */
export const STATE_CODES: Record<string, string> = {
  CLOSED: "CLOSED",
  GESCHLOSSEN: "CLOSED",
  STATE_REMINDER: "STATE_REMINDER",
  WAIT_EXTERNAL: "WAIT_EXTERNAL",
};

/** SOAP CFC endpoints relative to /api/webservices/ */
export type SoapCfc =
  | "Tickets"
  | "updateDocuments"
  | "addDocuments"
  | "Masterdata"
  | "Newsticker";

export function soapEndpointFor(cfc: SoapCfc = "Tickets"): string {
  const base = session.soapEndpoint.replace(/Tickets\.cfc$/i, "");
  return `${base}${cfc}.cfc`;
}
