/**
 * Dokument aus Datasec direkt auf die Platte streamen (kein Base64, kein Komplettpuffer im RAM).
 * Timeout: Leerlauf-Timeout (keine Bytes für idleTimeoutMs) + Obergrenze, die mit der Größe wächst –
 * große Dateien laufen also durch, hängende Verbindungen werden trotzdem abgebrochen.
 */
import { createWriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { QuickXorHash } from "./quickxor.js";

export interface DownloadResult {
  ok: boolean;
  httpStatus: number;
  bytes: number;
  sha256: string | null;
  quickXor: string | null;
  contentType: string | null;
  isBinary: boolean;
  /** Text, falls Datasec keinen Binärinhalt liefert (z. B. Mail als Text) */
  text?: string;
  error?: string;
  ms: number;
}

export function isBinaryContentType(ct: string | null): boolean {
  return !!ct && (/application\/(pdf|x-dw-zip|octet-stream|zip)/i.test(ct) || (!/xml|json|text|javascript/i.test(ct) && !ct.includes("html")));
}

export async function streamToFile(o: {
  url: string;
  destPath: string;
  idleTimeoutMs?: number;
  /** Basis-Obergrenze; zusätzlich +perMbMs je MB laut Content-Length */
  maxMs?: number;
  perMbMs?: number;
  fetchImpl?: typeof fetch;
  redact?: (s: string) => string;
}): Promise<DownloadResult> {
  const t0 = Date.now();
  const f = o.fetchImpl ?? fetch;
  const idle = o.idleTimeoutMs ?? 60_000;
  const ctrl = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctrl.abort(new Error(`Leerlauf-Timeout ${idle} ms`)), idle);
  };
  let hardTimer: NodeJS.Timeout | undefined;
  const red = o.redact ?? ((s: string) => s);
  const tmp = `${o.destPath}.part`;
  const fail = (httpStatus: number, error: string, contentType: string | null = null): DownloadResult => ({ ok: false, httpStatus, bytes: 0, sha256: null, quickXor: null, contentType, isBinary: false, error: red(error), ms: Date.now() - t0 });
  try {
    bumpIdle();
    const res = await f(o.url, { method: "GET", signal: ctrl.signal });
    const ct = res.headers.get("content-type");
    const len = Number(res.headers.get("content-length") ?? 0);
    const hard = (o.maxMs ?? 300_000) + (len > 0 ? (len / 1e6) * (o.perMbMs ?? 10_000) : 0);
    hardTimer = setTimeout(() => ctrl.abort(new Error(`Gesamt-Timeout ${Math.round(hard)} ms`)), hard);
    if (!res.ok) return fail(res.status, `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`, ct);
    const binary = isBinaryContentType(ct);
    if (!binary) {
      const text = red(await res.text());
      const buf = Buffer.from(text, "utf8");
      const ws = createWriteStream(tmp);
      await new Promise<void>((resolve, reject) => ws.end(buf, () => resolve()).on("error", reject));
      await rename(tmp, o.destPath);
      return { ok: true, httpStatus: res.status, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), quickXor: new QuickXorHash().update(buf).digestBase64(), contentType: ct, isBinary: false, text, ms: Date.now() - t0 };
    }
    if (!res.body) return fail(res.status, "leerer Antwortkörper", ct);
    const sha = createHash("sha256");
    const qx = new QuickXorHash();
    let bytes = 0;
    const ws = createWriteStream(tmp);
    const done = new Promise<void>((resolve, reject) => {
      ws.on("finish", () => resolve());
      ws.on("error", reject);
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      bumpIdle();
      sha.update(value);
      qx.update(value);
      bytes += value.length;
      if (!ws.write(value)) await new Promise<void>((r) => ws.once("drain", () => r()));
    }
    ws.end();
    await done;
    await rename(tmp, o.destPath);
    return { ok: true, httpStatus: res.status, bytes, sha256: sha.digest("hex"), quickXor: qx.digestBase64(), contentType: ct, isBinary: true, ms: Date.now() - t0 };
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    const reason = ctrl.signal.aborted && ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : e instanceof Error ? e.message : String(e);
    return fail(0, reason);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
}
