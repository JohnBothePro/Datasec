/**
 * Microsoft Graph: App-Anmeldung per Zertifikat (client assertion, kein Secret) und Upload in Johns OneDrive.
 * Der private Schlüssel verlässt den Windows-Zertifikatsspeicher nie: signiert wird über einen Signer
 * (auf dem Server: scripts/archive/sign-assertion.ps1, .NET RSA.SignData mit nicht exportierbarem Schlüssel).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, stat } from "node:fs/promises";

export type Signer = (data: Buffer) => Promise<Buffer>;

export interface CertCredential {
  tenantId: string;
  clientId: string;
  /** SHA-1-Fingerabdruck des Zertifikats (hex, wie im Windows-Zertifikatsspeicher). */
  thumbprintSha1: string;
  /** optional SHA-256-Fingerabdruck (hex) für den Header x5t#S256 */
  thumbprintSha256?: string;
  sign: Signer;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const hexToB64url = (hex: string) => b64url(Buffer.from(hex.replace(/[^0-9a-f]/gi, ""), "hex"));

export function tokenEndpoint(tenantId: string): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;
}

export async function buildClientAssertion(c: CertCredential, nowSec = Math.floor(Date.now() / 1000)): Promise<string> {
  const header: Record<string, string> = { alg: "RS256", typ: "JWT", x5t: hexToB64url(c.thumbprintSha1) };
  if (c.thumbprintSha256) header["x5t#S256"] = hexToB64url(c.thumbprintSha256);
  const payload = { aud: tokenEndpoint(c.tenantId), iss: c.clientId, sub: c.clientId, jti: randomUUID(), nbf: nowSec - 60, iat: nowSec, exp: nowSec + 600 };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await c.sign(Buffer.from(signingInput, "ascii"));
  return `${signingInput}.${b64url(sig)}`;
}

/** Signer über PowerShell + Windows-Zertifikatsspeicher (nur auf dem Server). */
export function windowsCertSigner(o: { thumbprint: string; scriptPath: string; store?: string; timeoutMs?: number }): Signer {
  return (data) =>
    new Promise((resolve, reject) => {
      const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", o.scriptPath, "-Thumbprint", o.thumbprint];
      if (o.store) args.push("-Store", o.store);
      const p = spawn("powershell.exe", args, { windowsHide: true });
      let out = "";
      let err = "";
      const timer = setTimeout(() => p.kill(), o.timeoutMs ?? 30_000);
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => (clearTimeout(timer), reject(e)));
      p.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || !out.trim()) return reject(new Error(`Signer fehlgeschlagen (Code ${code}): ${err.slice(0, 300)}`));
        resolve(Buffer.from(out.trim(), "base64"));
      });
      p.stdin.end(data.toString("base64"));
    });
}

export class TokenProvider {
  private cached: { token: string; exp: number } | null = null;
  constructor(
    private readonly cred: CertCredential,
    private readonly f: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {}

  invalidate(): void {
    this.cached = null;
  }

  async get(): Promise<string> {
    if (this.cached && this.cached.exp - 5 * 60_000 > this.now()) return this.cached.token;
    const assertion = await buildClientAssertion(this.cred, Math.floor(this.now() / 1000));
    const body = new URLSearchParams({
      client_id: this.cred.clientId,
      scope: "https://graph.microsoft.com/.default",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
      grant_type: "client_credentials",
    });
    const r = await this.f(tokenEndpoint(this.cred.tenantId), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!r.ok || !j.access_token) throw new Error(`Token-Abruf fehlgeschlagen: HTTP ${r.status} ${j.error ?? ""} ${(j.error_description ?? "").split("\r\n")[0]}`.trim());
    this.cached = { token: j.access_token, exp: this.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }
}

export interface UploadResult {
  ok: boolean;
  itemId?: string;
  size?: number;
  quickXor?: string;
  attempts: number;
  throttled?: boolean;
  retryAfterMs?: number;
  error?: string;
  mode?: "simple" | "session";
}

export interface GraphUploaderOptions {
  token: { get(): Promise<string>; invalidate(): void };
  driveId: string;
  /** Item-ID des Archiv-Wurzelordners ("Datasec Tickets"). */
  rootItemId: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Stückgröße für Upload-Sessions; Vielfaches von 320 KiB (Default 10 MiB = 32 × 320 KiB). */
  chunkSize?: number;
  /** bis zu dieser Größe einfacher PUT (Default 4 MiB). */
  simpleMax?: number;
  maxRetries?: number;
  /** Upload-Session merken/abfragen (Manifest), damit Abbrüche fortgesetzt werden. */
  sessionStore?: { get(remote: string): string | undefined; set(remote: string, url: string | null, expires?: string): void };
  graphBase?: string;
}

const CHUNK_UNIT = 320 * 1024;

export function encodeRemotePath(p: string): string {
  return p.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly retryAfterMs?: number
  ) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

export class GraphUploader {
  private readonly f: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly chunk: number;
  private readonly simpleMax: number;
  private readonly maxRetries: number;
  private readonly base: string;
  private readonly folders = new Set<string>();
  requests = 0;
  throttles = 0;

  constructor(private readonly o: GraphUploaderOptions) {
    this.f = o.fetch ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const c = o.chunkSize ?? 32 * CHUNK_UNIT;
    this.chunk = Math.max(CHUNK_UNIT, Math.floor(c / CHUNK_UNIT) * CHUNK_UNIT);
    this.simpleMax = o.simpleMax ?? 4 * 1024 * 1024;
    this.maxRetries = o.maxRetries ?? 6;
    this.base = (o.graphBase ?? "https://graph.microsoft.com/v1.0").replace(/\/$/, "");
  }

  private itemUrl(remote: string, suffix: string): string {
    return `${this.base}/drives/${encodeURIComponent(this.o.driveId)}/items/${encodeURIComponent(this.o.rootItemId)}:/${encodeRemotePath(remote)}:${suffix}`;
  }

  /** Graph-Aufruf mit Token, 401-Refresh, 429/5xx-Backoff (Retry-After). */
  private async call(url: string, init: RequestInit, opts: { auth?: boolean } = {}): Promise<{ status: number; json: Record<string, unknown>; text: string; throttledMs: number }> {
    let throttledMs = 0;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) };
      if (opts.auth !== false) headers.Authorization = `Bearer ${await this.o.token.get()}`;
      this.requests++;
      let r: Response;
      try {
        r = await this.f(url, { ...init, headers });
      } catch (e) {
        if (attempt >= this.maxRetries) throw e;
        await this.sleep(Math.min(60_000, 1000 * 2 ** attempt));
        continue;
      }
      const text = await r.text();
      if (r.status === 401 && opts.auth !== false && !refreshed) {
        refreshed = true;
        this.o.token.invalidate();
        continue;
      }
      if ((r.status === 429 || r.status === 503 || r.status === 502 || r.status === 504 || r.status === 500) && attempt < this.maxRetries) {
        const ra = Number(r.headers.get("retry-after"));
        const wait = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(120_000, 2000 * 2 ** attempt);
        if (r.status === 429 || r.status === 503) {
          this.throttles++;
          throttledMs += wait;
        }
        await this.sleep(wait);
        continue;
      }
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        /* kein JSON */
      }
      if (r.status >= 400) throw Object.assign(new HttpError(r.status, text), { throttledMs });
      return { status: r.status, json, text, throttledMs };
    }
  }

  /** Ordnerkette unter dem Wurzelordner anlegen (nur falls der Pfad-Upload sie nicht selbst anlegt). */
  async ensureFolders(remoteDir: string): Promise<void> {
    const parts = remoteDir.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      const parent = cur;
      cur = cur ? `${cur}/${p}` : p;
      if (this.folders.has(cur)) continue;
      const url = parent
        ? `${this.itemUrl(parent, "/children")}`
        : `${this.base}/drives/${encodeURIComponent(this.o.driveId)}/items/${encodeURIComponent(this.o.rootItemId)}/children`;
      try {
        await this.call(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: p, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409)) throw e;
      }
      this.folders.add(cur);
    }
  }

  private async readRange(path: string, start: number, len: number): Promise<Buffer> {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(len);
      let off = 0;
      while (off < len) {
        const { bytesRead } = await fh.read(buf, off, len - off, start + off);
        if (bytesRead === 0) break;
        off += bytesRead;
      }
      return off === len ? buf : buf.subarray(0, off);
    } finally {
      await fh.close();
    }
  }

  private async verify(remote: string, item: Record<string, unknown>, expect: { size: number; quickXor: string }): Promise<UploadResult> {
    let it = item;
    for (let i = 0; i < 4; i++) {
      const hash = ((it.file as { hashes?: { quickXorHash?: string } } | undefined)?.hashes?.quickXorHash) ?? null;
      if (hash && typeof it.size === "number") {
        const ok = hash === expect.quickXor && it.size === expect.size;
        return { ok, itemId: String(it.id ?? ""), size: it.size as number, quickXor: hash, attempts: 1, error: ok ? undefined : `Prüfsumme/Größe weicht ab (remote ${it.size} B, ${hash})` };
      }
      await this.sleep(1500 * (i + 1));
      it = (await this.call(this.itemUrl(remote, "?$select=id,size,file"), { method: "GET" })).json;
    }
    return { ok: false, attempts: 1, error: "Graph liefert keine Prüfsumme (quickXorHash)" };
  }

  /**
   * Datei hochladen und gegen QuickXorHash + Größe prüfen. Erst bei ok=true darf lokal gelöscht werden.
   * remote = Pfad relativ zum Wurzelordner, z.B. "01 Bescheinigungen und Stammdaten/Neue Kontaktdaten/32-…/ticket.json".
   */
  async uploadFile(localPath: string, remote: string, expect: { quickXor: string; size?: number }): Promise<UploadResult> {
    const size = expect.size ?? (await stat(localPath)).size;
    const exp = { size, quickXor: expect.quickXor };
    const before = this.throttles;
    try {
      const r = size <= this.simpleMax ? await this.simple(localPath, remote, exp) : await this.session(localPath, remote, exp);
      return { ...r, throttled: this.throttles > before };
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 0;
      if (status === 404 && !this.folders.has(remote.split("/").slice(0, -1).join("/"))) {
        // Zielordner fehlt → anlegen und einmal wiederholen
        try {
          await this.ensureFolders(remote.split("/").slice(0, -1).join("/"));
          const r = size <= this.simpleMax ? await this.simple(localPath, remote, exp) : await this.session(localPath, remote, exp);
          return { ...r, throttled: this.throttles > before };
        } catch (e2) {
          return { ok: false, attempts: 2, error: String(e2 instanceof Error ? e2.message : e2), throttled: this.throttles > before };
        }
      }
      return { ok: false, attempts: 1, error: String(e instanceof Error ? e.message : e), throttled: this.throttles > before };
    }
  }

  private async simple(localPath: string, remote: string, exp: { size: number; quickXor: string }): Promise<UploadResult> {
    const body = exp.size ? await this.readRange(localPath, 0, exp.size) : Buffer.alloc(0);
    const r = await this.call(this.itemUrl(remote, "/content?@microsoft.graph.conflictBehavior=replace"), {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(body),
    });
    return { ...(await this.verify(remote, r.json, exp)), mode: "simple" };
  }

  private async session(localPath: string, remote: string, exp: { size: number; quickXor: string }): Promise<UploadResult> {
    let uploadUrl = this.o.sessionStore?.get(remote);
    let next = 0;
    if (uploadUrl) {
      try {
        const s = await this.call(uploadUrl, { method: "GET" }, { auth: false });
        const ranges = (s.json.nextExpectedRanges as string[] | undefined) ?? [];
        next = ranges.length ? Number(String(ranges[0]).split("-")[0]) : 0;
      } catch {
        uploadUrl = undefined;
        this.o.sessionStore?.set(remote, null);
      }
    }
    if (!uploadUrl) {
      const s = await this.call(this.itemUrl(remote, "/createUploadSession"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
      });
      uploadUrl = String(s.json.uploadUrl ?? "");
      if (!uploadUrl) throw new Error("createUploadSession ohne uploadUrl");
      this.o.sessionStore?.set(remote, uploadUrl, s.json.expirationDateTime as string | undefined);
      next = 0;
    }
    let last: Record<string, unknown> = {};
    while (next < exp.size) {
      const len = Math.min(this.chunk, exp.size - next);
      const buf = await this.readRange(localPath, next, len);
      const r = await this.call(
        uploadUrl,
        { method: "PUT", headers: { "Content-Length": String(buf.length), "Content-Range": `bytes ${next}-${next + buf.length - 1}/${exp.size}` }, body: new Uint8Array(buf) },
        { auth: false }
      );
      last = r.json;
      if (r.status === 200 || r.status === 201) {
        next = exp.size;
        break;
      }
      const ranges = (r.json.nextExpectedRanges as string[] | undefined) ?? [];
      next = ranges.length ? Number(String(ranges[0]).split("-")[0]) : next + buf.length;
    }
    this.o.sessionStore?.set(remote, null);
    return { ...(await this.verify(remote, last, exp)), mode: "session" };
  }
}
