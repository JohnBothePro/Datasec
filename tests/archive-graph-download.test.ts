import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cSign, verify as cVerify, createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildClientAssertion, GraphUploader, TokenProvider, encodeRemotePath } from "../src/archive/graph.js";
import { quickXorBase64 } from "../src/archive/quickxor.js";
import { streamToFile } from "../src/archive/download.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const signer = async (d: Buffer) => cSign("sha256", d, privateKey);
const cred = { tenantId: "tenant-x", clientId: "client-x", thumbprintSha1: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", thumbprintSha256: "00".repeat(32), sign: signer };

/** Mini-Graph im Speicher: PUT content, createUploadSession, Chunks, GET item, children. */
function fakeGraph(opts: { throttleFirst?: number; corrupt?: boolean; missingFolders?: boolean } = {}) {
  const files = new Map<string, Buffer>();
  const folders = new Set<string>([""]);
  const sessions = new Map<string, { path: string; size: number; parts: Buffer[]; next: number }>();
  let throttles = opts.throttleFirst ?? 0;
  const calls: string[] = [];
  let tokenCalls = 0;
  const item = (path: string) => {
    const b = files.get(path)!;
    const q = quickXorBase64(opts.corrupt ? Buffer.concat([b, Buffer.from("x")]) : b);
    return { id: `id-${path}`, size: b.length, file: { hashes: { quickXorHash: q } } };
  };
  const pathOf = (url: string) => decodeURIComponent(url.split("/items/root-id:/")[1]?.split(":")[0] ?? "");
  const parentOk = (p: string) => !opts.missingFolders || folders.has(p.split("/").slice(0, -1).join("/"));
  const res = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.replace(/^https:\/\/[^/]+/, "")}`);
    if (url.includes("login.microsoftonline.com")) {
      tokenCalls++;
      return res(200, { access_token: `tok${tokenCalls}`, expires_in: 3600 });
    }
    if (throttles > 0 && method === "PUT") {
      throttles--;
      return res(429, { error: { code: "tooManyRequests" } }, { "retry-after": "2" });
    }
    if (url.startsWith("https://upload.example/")) {
      const id = url.split("/").pop()!;
      const s = sessions.get(id);
      if (!s) return res(404, { error: { code: "itemNotFound" } });
      if (method === "GET") return res(200, { nextExpectedRanges: [`${s.next}-`] });
      const [, a, b] = (init!.headers as Record<string, string>)["Content-Range"].match(/bytes (\d+)-(\d+)\//)!;
      assert.equal(Number(a), s.next, "Chunk-Start passt");
      s.parts.push(Buffer.from(init!.body as Uint8Array));
      s.next = Number(b) + 1;
      if (s.next >= s.size) {
        files.set(s.path, Buffer.concat(s.parts));
        sessions.delete(id);
        return res(201, item(s.path));
      }
      return res(202, { nextExpectedRanges: [`${s.next}-`] });
    }
    assert.match(String((init?.headers as Record<string, string>)?.Authorization), /^Bearer tok/);
    if (url.endsWith("/children") && method === "POST") {
      const parent = url.includes("/items/root-id/children") ? "" : pathOf(url);
      const name = JSON.parse(String(init!.body)).name;
      const p = parent ? `${parent}/${name}` : name;
      if (folders.has(p)) return res(409, { error: { code: "nameAlreadyExists" } });
      folders.add(p);
      return res(201, { id: `f-${p}`, folder: {} });
    }
    const path = pathOf(url);
    if (url.includes(":/content")) {
      if (!parentOk(path)) return res(404, { error: { code: "itemNotFound" } });
      files.set(path, Buffer.from(init!.body as Uint8Array));
      return res(201, item(path));
    }
    if (url.includes(":/createUploadSession")) {
      if (!parentOk(path)) return res(404, { error: { code: "itemNotFound" } });
      const id = `s${sessions.size + 1}`;
      sessions.set(id, { path, size: -1, parts: [], next: 0 });
      return res(200, { uploadUrl: `https://upload.example/${id}`, expirationDateTime: "2026-12-10T00:00:00Z" });
    }
    if (method === "GET" && files.has(path)) return res(200, item(path));
    return res(404, { error: { code: "itemNotFound" } });
  }) as typeof fetch;
  return { f, files, folders, sessions, calls, setSessionSize: (id: string, n: number) => (sessions.get(id)!.size = n), tokenCalls: () => tokenCalls };
}

describe("Graph-Anmeldung per Zertifikat", () => {
  it("client assertion ist korrekt signiert (RS256, x5t, aud/iss/sub)", async () => {
    const jwt = await buildClientAssertion(cred, 1_800_000_000);
    const [h, p, s] = jwt.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    assert.equal(header.alg, "RS256");
    assert.equal(Buffer.from(header.x5t, "base64url").toString("hex"), cred.thumbprintSha1);
    assert.ok(header["x5t#S256"]);
    assert.equal(payload.aud, "https://login.microsoftonline.com/tenant-x/oauth2/v2.0/token");
    assert.equal(payload.iss, "client-x");
    assert.equal(payload.sub, "client-x");
    assert.equal(payload.exp - payload.iat, 600);
    assert.ok(cVerify("sha256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, "base64url")));
  });
  it("Token wird gecacht und vor Ablauf erneuert; kein Secret im Request", async () => {
    let t = 0;
    let body = "";
    const f = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ access_token: `T${++t}`, expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    let now = 0;
    const tp = new TokenProvider(cred, f, () => now);
    assert.equal(await tp.get(), "T1");
    assert.equal(await tp.get(), "T1");
    now = 56 * 60_000;
    assert.equal(await tp.get(), "T2");
    assert.ok(body.includes("client_assertion_type=urn"));
    assert.ok(!body.includes("client_secret"));
  });
});

describe("GraphUploader", () => {
  const dir = mkdtempSync(join(tmpdir(), "gu-"));
  const mk = (name: string, size: number) => {
    const b = Buffer.alloc(size);
    for (let i = 0; i < size; i++) b[i] = (i * 7 + 3) & 0xff;
    const p = join(dir, name);
    writeFileSync(p, b);
    return { p, b, q: quickXorBase64(b) };
  };
  const tokens = (g: ReturnType<typeof fakeGraph>) => new TokenProvider(cred, g.f);

  it("kleine Datei: einfacher PUT, Prüfsumme bestätigt", async () => {
    const g = fakeGraph();
    const { p, b, q } = mk("klein.json", 5000);
    const up = new GraphUploader({ token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async () => undefined });
    const r = await up.uploadFile(p, "01 Bescheinigungen/Neue Kontaktdaten/32-1/ticket.json", { quickXor: q });
    assert.ok(r.ok, r.error);
    assert.equal(r.mode, "simple");
    assert.deepEqual(g.files.get("01 Bescheinigungen/Neue Kontaktdaten/32-1/ticket.json"), b);
  });

  it("große Datei: Upload-Session in 320-KiB-Vielfachen, Prüfsumme bestätigt, Session danach gelöscht", async () => {
    const g = fakeGraph();
    const { p, b, q } = mk("gross.pdf", 2_500_000);
    const store = new Map<string, string>();
    const up = new GraphUploader({
      token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async () => undefined, simpleMax: 1_000_000, chunkSize: 700_000,
      sessionStore: { get: (r) => store.get(r), set: (r, u) => (u ? store.set(r, u) : store.delete(r)) },
    });
    // Größe der Session im Fake setzen, sobald sie existiert
    const origF = g.f;
    const wrapped = (async (u: string | URL | Request, i?: RequestInit) => {
      const r = await origF(u, i);
      if (String(u).includes("createUploadSession")) g.setSessionSize(`s${g.sessions.size}`, b.length);
      return r;
    }) as typeof fetch;
    (up as unknown as { f: typeof fetch }).f = wrapped;
    const r = await up.uploadFile(p, "x/anlagen/gross.pdf", { quickXor: q });
    assert.ok(r.ok, r.error);
    assert.equal(r.mode, "session");
    assert.deepEqual(g.files.get("x/anlagen/gross.pdf"), b);
    const chunkPuts = g.calls.filter((c) => c.startsWith("PUT /s"));
    assert.equal(chunkPuts.length, Math.ceil(b.length / (2 * 320 * 1024))); // 700000 → abgerundet auf 655360
    assert.equal(store.size, 0);
  });

  it("setzt abgebrochene Session fort (nextExpectedRanges)", async () => {
    const g = fakeGraph();
    const { p, b, q } = mk("resume.pdf", 1_400_000);
    g.sessions.set("s9", { path: "x/resume.pdf", size: b.length, parts: [b.subarray(0, 655360)], next: 655360 });
    const store = new Map([["x/resume.pdf", "https://upload.example/s9"]]);
    const up = new GraphUploader({ token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async () => undefined, simpleMax: 100, chunkSize: 655360, sessionStore: { get: (r) => store.get(r), set: (r, u) => (u ? store.set(r, u) : store.delete(r)) } });
    const r = await up.uploadFile(p, "x/resume.pdf", { quickXor: q });
    assert.ok(r.ok, r.error);
    assert.deepEqual(g.files.get("x/resume.pdf"), b);
    assert.ok(!g.calls.some((c) => c.includes("createUploadSession")), "keine neue Session");
  });

  it("429 mit Retry-After: wartet und meldet Drosselung", async () => {
    const g = fakeGraph({ throttleFirst: 2 });
    const { p, q } = mk("t.md", 100);
    const waits: number[] = [];
    const up = new GraphUploader({ token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async (ms) => void waits.push(ms) });
    const r = await up.uploadFile(p, "x/t.md", { quickXor: q });
    assert.ok(r.ok);
    assert.equal(r.throttled, true);
    assert.deepEqual(waits.slice(0, 2), [2000, 2000]);
  });

  it("abweichende Prüfsumme → ok=false (lokale Datei darf nicht gelöscht werden)", async () => {
    const g = fakeGraph({ corrupt: true });
    const { p, q } = mk("c.md", 100);
    const up = new GraphUploader({ token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async () => undefined });
    const r = await up.uploadFile(p, "x/c.md", { quickXor: q });
    assert.equal(r.ok, false);
    assert.match(String(r.error), /Prüfsumme/);
  });

  it("fehlender Zielordner → Ordner anlegen und wiederholen", async () => {
    const g = fakeGraph({ missingFolders: true });
    const { p, q } = mk("m.md", 100);
    const up = new GraphUploader({ token: tokens(g), driveId: "d", rootItemId: "root-id", fetch: g.f, sleep: async () => undefined });
    const r = await up.uploadFile(p, "01 FG/Schlagwort/32-1/timeline.md", { quickXor: q });
    assert.ok(r.ok, r.error);
    assert.ok(g.folders.has("01 FG/Schlagwort/32-1"));
  });

  it("Pfad-Kodierung je Segment", () => {
    assert.equal(encodeRemotePath("01 A/Ä #1/x.pdf"), "01%20A/%C3%84%20%231/x.pdf");
  });
});

describe("Streaming-Download", () => {
  const dir = mkdtempSync(join(tmpdir(), "dl-"));
  it("streamt Binärdaten auf die Platte, Hashes stimmen", async () => {
    const data = Buffer.alloc(3_000_000, 7);
    const f = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < data.length; i += 65536) c.enqueue(new Uint8Array(data.subarray(i, i + 65536)));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/pdf", "content-length": String(data.length) } }
      )) as typeof fetch;
    const dest = join(dir, "a.pdf");
    const r = await streamToFile({ url: "http://x", destPath: dest, fetchImpl: f });
    assert.ok(r.ok, r.error);
    assert.equal(r.bytes, data.length);
    assert.equal(r.sha256, createHash("sha256").update(data).digest("hex"));
    assert.equal(r.quickXor, quickXorBase64(data));
    assert.deepEqual(readFileSync(dest), data);
  });
  it("Leerlauf-Timeout bricht hängende Übertragung ab, keine Teildatei bleibt liegen", async () => {
    const f = (async (_u: string | URL | Request, init?: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1, 2, 3]));
            init?.signal?.addEventListener("abort", () => c.error(new Error("aborted")));
          },
        }),
        { status: 200, headers: { "content-type": "application/octet-stream" } }
      )) as typeof fetch;
    const dest = join(dir, "h.bin");
    const r = await streamToFile({ url: "http://x", destPath: dest, fetchImpl: f, idleTimeoutMs: 50 });
    assert.equal(r.ok, false);
    assert.match(String(r.error), /Leerlauf/);
    assert.ok(!existsSync(dest) && !existsSync(`${dest}.part`));
  });
  it("HTTP-Fehler: Token wird im Fehlertext geschwärzt", async () => {
    const f = (async () => new Response("bad authtoken=SECRET123", { status: 500, headers: { "content-type": "text/plain" } })) as typeof fetch;
    const r = await streamToFile({ url: "http://x", destPath: join(dir, "e.bin"), fetchImpl: f, redact: (s) => s.replace("SECRET123", "***") });
    assert.equal(r.ok, false);
    assert.ok(!String(r.error).includes("SECRET123"));
  });
});
