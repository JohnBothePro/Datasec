import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanSegment, docFileName, fileName, isSignatureImage, mailAttachmentFileName, checkRemotePath } from "../src/archive/names.js";
import { AdaptiveLimiter } from "../src/archive/limiter.js";
import { Manifest } from "../src/archive/manifest.js";

describe("Dateinamen", () => {
  it("Echtfall aus der Messung: Endung bleibt, kein Leerzeichen am Ende, kurz", () => {
    const n = mailAttachmentFileName(46, 2, "ARBEITSSCHEIN_MAENGELMELDUNG_HIBATOLLAH_SALIM_AB_2025-10-21 (1).PDF");
    assert.match(n, /^46-2_ARBEITSSCHEIN.*\.pdf$/);
    assert.ok(n.length <= 50, n);
    assert.ok(!/\s\.pdf$/.test(n));
  });
  it("Dokumentname mit Datum + Betreff, verbotene Zeichen ersetzt", () => {
    const n = docFileName(7, "2026-11-23 13:38:04", 'AW: Mängel "Heizung" <dringend> / Bad?', "pdf");
    assert.equal(n.slice(0, 12), "07_20261123_");
    assert.ok(!/["*:<>?/\\|]/.test(n), n);
    assert.ok(n.endsWith(".pdf"));
  });
  it("Segment: Punkt/Leerzeichen am Ende weg, reservierte Namen, leer → Fallback", () => {
    assert.equal(cleanSegment("Heizung . . "), "Heizung");
    assert.equal(cleanSegment("CON"), "_CON");
    assert.equal(cleanSegment("   ", 10, "x"), "x");
    assert.equal(cleanSegment("Aufzug / Fahrkorbtür defekt"), "Aufzug - Fahrkorbtür defekt");
  });
  it("fileName ohne Endung + lange Namen", () => {
    assert.equal(fileName("abc", 60), "abc");
    const long = fileName("x".repeat(200) + ".docx", 40);
    assert.ok(long.endsWith(".docx") && long.length <= 40);
  });
  it("Signaturbilder erkennen, echte Fotos behalten", () => {
    assert.ok(isSignatureImage("image001.png", 4164));
    assert.ok(isSignatureImage("image003.jpg", 30_000));
    assert.ok(!isSignatureImage("Wasserschaden.jpg", 850_000));
    assert.ok(!isSignatureImage("Rechnung.pdf", 3_000));
  });
  it("SharePoint-Pfadlänge", () => {
    assert.ok(checkRemotePath("a".repeat(300), 80).ok);
    assert.ok(!checkRemotePath("a".repeat(350), 80).ok);
  });
});

describe("AdaptiveLimiter", () => {
  it("halbiert bei Drosselung, erholt sich schrittweise, Pause bei Retry-After", () => {
    let t = 0;
    const l = new AdaptiveLimiter({ start: 4, max: 4, recoverAfter: 3, now: () => t });
    l.report({ ok: true, avgCallMs: 200 });
    l.report({ ok: false, throttled: true, retryAfterMs: 5000 });
    assert.equal(l.limit, 2);
    assert.equal(l.pauseMs(), 5000);
    t = 6000;
    assert.equal(l.pauseMs(), 0);
    for (let i = 0; i < 3; i++) l.report({ ok: true, avgCallMs: 200 });
    assert.equal(l.limit, 3);
    l.report({ ok: true, avgCallMs: 2000 }); // langsam
    assert.equal(l.limit, 2);
    l.report({ ok: false });
    l.report({ ok: false });
    assert.equal(l.limit, 1); // nie unter min
  });
  it("lässt nie mehr als limit gleichzeitig laufen", async () => {
    const l = new AdaptiveLimiter({ start: 2, max: 2 });
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        await l.acquire();
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        l.release();
      })
    );
    assert.equal(peak, 2);
  });
});

describe("Manifest", () => {
  it("rekonstruiert Zustand, ignoriert kaputte letzte Zeile, Dedupe über sha256", () => {
    const dir = mkdtempSync(join(tmpdir(), "man-"));
    const p = join(dir, "manifest.jsonl");
    const m = new Manifest(p);
    m.file({ ticketnr: "A", remote: "x/A/anlagen/1.pdf", wave: 2, status: "uploaded", sha256: "h1", bytes: 10 });
    m.ticket("A", "done");
    m.ticket("B", "failed", { error: "x" });
    m.session("x/B/big.pdf", "https://upload/1");
    appendFileSync(p, '{"t":"file","remote":"kaputt');
    const m2 = new Manifest(p);
    assert.equal(m2.corruptLines, 1);
    assert.equal(m2.tickets.get("A")?.status, "done");
    assert.equal(m2.tickets.get("B")?.attempts, 1);
    assert.ok(m2.isFileDone("x/A/anlagen/1.pdf"));
    assert.equal(m2.dedupeTarget("h1", "y/C/anlagen/2.pdf"), "x/A/anlagen/1.pdf");
    assert.equal(m2.dedupeTarget("h1", "x/A/anlagen/1.pdf"), null);
    assert.equal(m2.sessions.get("x/B/big.pdf")?.uploadUrl, "https://upload/1");
  });
});
