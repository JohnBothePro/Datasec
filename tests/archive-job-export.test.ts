import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runArchive, remoteDirFor, type ArchiveConfig, type SelectionEntry } from "../src/archive/job.js";
import { exportTicket, type ExportDeps, type TicketExport, type ExportTicketOptions } from "../src/ticket-export.js";
import { quickXorFile } from "../src/archive/quickxor.js";
import { createHash } from "node:crypto";
import { Manifest } from "../src/archive/manifest.js";

const sel = (n: number, kw: string, nr = 1): SelectionEntry => ({ ticketid: `T${n}`, ticketnr: `32-260101-${String(n).padStart(5, "0")}`, nr, fachgebiet: "Bescheinigungen und Stammdaten", keyword: kw, create_on: `2026-01-0${(n % 9) + 1} 08:00:00` });

/** Fake-Export: schreibt ticket.json/timeline.md/texte.md + Anlagen; gleicher Inhalt "LOGO-PDF" in allen Tickets (Dedupe). */
function fakeExport(fail = new Set<string>()) {
  return async (o: ExportTicketOptions): Promise<{ ok: boolean; dir: string | null; data: TicketExport | null; error?: string }> => {
    if (fail.has(o.ticketnr!)) return { ok: false, dir: null, data: null, error: "Datasec 500" };
    const dir = join(o.outDir!, o.ticketnr!);
    mkdirSync(join(dir, "anlagen"), { recursive: true });
    const own = Buffer.from(`%PDF eigen ${o.ticketnr}`);
    const shared = Buffer.from("%PDF gleiche AGB fuer alle");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const files: Array<[string, Buffer]> = [["anlagen/01_20260101_Antrag.pdf", own], ["anlagen/01-1_AGB.pdf", shared]];
    if (o.includeFiles !== false) for (const [f, b] of files) writeFileSync(join(dir, f), b);
    const data = {
      ticketnr: o.ticketnr!, ticketid: o.ticketid!, context: { postkorb: "KPM Allgemein" }, containsBankData: false,
      summary: { zaehler: { mailsEin: 1, mailsAus: 1, dokumente: 2 }, geschlossenAm: "2026-01-05 10:00:00", dauerStunden: 50 },
      callStats: { notes: { n: 2, ms: 400, max: 250, bytes: 0 } },
      attachments: [
        {
          documentType: "TICKETANLAGEN", collectid: `C${o.ticketnr}`, file: o.includeFiles !== false ? files[0][0] : null, plannedFile: files[0][0], bytes: own.length, sha256: sha(own),
          mailAttachments: [
            { collectid: `A${o.ticketnr}`, filename: "AGB.pdf", file: o.includeFiles !== false ? files[1][0] : null, plannedFile: files[1][0], bytes: shared.length, sha256: sha(shared), containsBankData: false, textFile: null },
            { collectid: "L1", filename: "image001.png", file: null, bytes: 4000, containsBankData: false, textFile: null, skipped: "Signaturbild/Logo (klein) – weggelassen" },
          ],
        },
      ],
    } as unknown as TicketExport;
    writeFileSync(join(dir, "ticket.json"), JSON.stringify(data));
    writeFileSync(join(dir, "timeline.md"), `# ${o.ticketnr}`);
    writeFileSync(join(dir, "texte.md"), `# Texte ${o.ticketnr}`);
    return { ok: true, dir, data };
  };
}

function fakeUpload(opts: { failRemote?: RegExp } = {}) {
  const store = new Map<string, Buffer>();
  const order: string[] = [];
  const upload = async (local: string, remote: string, exp: { quickXor: string; size: number }) => {
    order.push(remote);
    if (opts.failRemote?.test(remote)) return { ok: false, attempts: 1, error: "HTTP 500" };
    const b = readFileSync(local);
    assert.equal(await quickXorFile(local), exp.quickXor);
    store.set(remote, b);
    return { ok: true, attempts: 1, itemId: `id-${remote}`, size: b.length, quickXor: exp.quickXor };
  };
  return { upload, store, order };
}

const cfg = (o: Partial<ArchiveConfig> = {}): ArchiveConfig => ({ enabled: true, mode: "both", fachgebiete: [1], concurrency: { start: 2, max: 2 }, uploadConcurrency: 2, ...o });

describe("Archiv-Job", () => {
  it("Welle 1 vor Welle 2, Dedupe über Tickets, Signaturbild weggelassen, lokal nach Prüfung gelöscht, Index + Übersicht", async () => {
    const work = mkdtempSync(join(tmpdir(), "arch-"));
    const u = fakeUpload();
    const selection = [sel(1, "Neue Kontaktdaten"), sel(2, "Neue Kontaktdaten"), sel(3, "Anforderung Mietbescheinigung"), sel(4, "Kaution", 9)];
    const st = await runArchive({ workDir: work, selection, readConfig: () => cfg(), exportOne: fakeExport(), upload: u.upload, sleep: async () => undefined });
    assert.equal(st.state, "finished");
    assert.equal(st.done, 3); // Fachgebiet 9 nicht ausgewählt
    const d1 = remoteDirFor(selection[0]);
    assert.equal(d1, "01 Bescheinigungen und Stammdaten/Neue Kontaktdaten/32-260101-00001");
    for (const f of ["ticket.json", "timeline.md", "texte.md", "anlagen/01_20260101_Antrag.pdf"]) assert.ok(u.store.has(`${d1}/${f}`), f);
    // gleiche AGB nur einmal hochgeladen
    const agb = [...u.store.keys()].filter((k) => k.endsWith("AGB.pdf"));
    assert.equal(agb.length, 1);
    assert.equal(st.filesDeduped, 2);
    assert.equal(st.filesSkipped, 3);
    // Welle 1 jedes Tickets vor seinen Originalen
    const i1 = u.order.indexOf(`${d1}/ticket.json`);
    const i2 = u.order.indexOf(`${d1}/anlagen/01_20260101_Antrag.pdf`);
    assert.ok(i1 >= 0 && i1 < i2);
    // ticket.json enthält Archiv-Angaben inkl. Dedupe-Verweis
    const tj = JSON.parse(u.store.get(`${remoteDirFor(selection[1])}/ticket.json`)!.toString());
    assert.equal(tj.archiv.ordner, remoteDirFor(selection[1]));
    assert.ok(tj.archiv.dateien.some((f: { dedupeOf?: string }) => f.dedupeOf?.endsWith("AGB.pdf")) || tj.archiv.dateien.some((f: { remote: string }) => f.remote.endsWith("AGB.pdf")));
    assert.equal(tj.archiv.weggelassen[0].file, "image001.png");
    // lokal aufgeräumt
    assert.deepEqual(readdirSync(join(work, "tickets")), []);
    // Index + Übersicht
    const idx = u.store.get("01 Bescheinigungen und Stammdaten/Neue Kontaktdaten/index.csv")!.toString();
    assert.match(idx, /^\ufeffticketnr;ticketid;schlagwort/);
    assert.equal(idx.trim().split("\r\n").length, 3);
    assert.match(u.store.get("01 Bescheinigungen und Stammdaten/00 Übersicht.md")!.toString(), /Neue Kontaktdaten \| 2 \|/);
    assert.ok(existsSync(join(work, "status.json")));
  });

  it("Fehler: Upload scheitert → Ticket failed, lokale Dateien bleiben; Wiederaufnahme lädt nur Fehlendes", async () => {
    const work = mkdtempSync(join(tmpdir(), "arch-"));
    const selection = [sel(1, "Neue Kontaktdaten"), sel(2, "Neue Kontaktdaten")];
    const u1 = fakeUpload({ failRemote: /00002\/timeline\.md$/ });
    const st1 = await runArchive({ workDir: work, selection, readConfig: () => cfg(), exportOne: fakeExport(), upload: u1.upload, sleep: async () => undefined });
    assert.equal(st1.done, 1);
    assert.equal(st1.failed, 1);
    assert.ok(existsSync(join(work, "tickets", "32-260101-00002", "timeline.md")), "lokal behalten");
    const u2 = fakeUpload();
    const st2 = await runArchive({ workDir: work, selection, readConfig: () => cfg(), exportOne: fakeExport(), upload: u2.upload, sleep: async () => undefined });
    assert.equal(st2.skippedDone, 1);
    assert.equal(st2.done, 1);
    assert.ok(u2.store.has(`${remoteDirFor(selection[1])}/timeline.md`));
    assert.ok(!u2.store.has(`${remoteDirFor(selection[1])}/ticket.json`), "schon hochgeladen → übersprungen");
    assert.ok(!u2.order.some((r) => r.includes("00001/")), "fertiges Ticket nicht erneut");
  });

  it("Stopp über enabled=false und limit (Pilot)", async () => {
    const work = mkdtempSync(join(tmpdir(), "arch-"));
    const selection = Array.from({ length: 10 }, (_, i) => sel(i + 1, "Neue Kontaktdaten"));
    const u = fakeUpload();
    const st = await runArchive({ workDir: work, selection, readConfig: () => cfg({ limit: 3 }), exportOne: fakeExport(), upload: u.upload, sleep: async () => undefined });
    assert.equal(st.state, "stopped");
    assert.equal(st.done, 3);
    let calls = 0;
    const st2 = await runArchive({ workDir: work, selection, readConfig: () => cfg({ enabled: ++calls < 4 }), exportOne: fakeExport(), upload: u.upload, sleep: async () => undefined });
    assert.equal(st2.stopReason, "enabled=false in archive.json");
    assert.ok(st2.done < 7);
  });

  it("Export-Fehler drosselt die Parallelität", async () => {
    const work = mkdtempSync(join(tmpdir(), "arch-"));
    const selection = Array.from({ length: 4 }, (_, i) => sel(i + 1, "Neue Kontaktdaten"));
    const st = await runArchive({ workDir: work, selection, readConfig: () => cfg({ concurrency: { start: 4, max: 4 } }), exportOne: fakeExport(new Set(selection.map((s) => s.ticketnr))), upload: fakeUpload().upload, sleep: async () => undefined });
    assert.equal(st.failed, 4);
    assert.ok(st.exportLimit < 4);
    assert.ok(st.limiterEvents.some((e) => /Fehler/.test(e.reason)));
  });

  it("Modus wave1 merkt Originale vor, wave2 holt sie nach (mit Dedupe)", async () => {
    const work = mkdtempSync(join(tmpdir(), "arch-"));
    const selection = [sel(1, "Neue Kontaktdaten"), sel(2, "Neue Kontaktdaten")];
    const u = fakeUpload();
    const st1 = await runArchive({ workDir: work, selection, readConfig: () => cfg({ mode: "wave1" }), exportOne: fakeExport(), upload: u.upload, sleep: async () => undefined });
    assert.equal(st1.done, 2);
    assert.ok(![...u.store.keys()].some((k) => k.includes("/anlagen/")));
    const man = new Manifest(join(work, "manifest.jsonl"));
    assert.equal(man.docs.size, 4);
    const st2 = await runArchive({
      workDir: work, selection, readConfig: () => cfg({ mode: "wave2" }), exportOne: fakeExport(), upload: u.upload, sleep: async () => undefined,
      downloadOriginal: async (o) => {
        const b = Buffer.from(o.collectid.startsWith("A") ? "%PDF gleiche AGB fuer alle" : `%PDF eigen ${o.collectid}`);
        writeFileSync(o.destPath, b);
        const { quickXorBase64 } = await import("../src/archive/quickxor.js");
        return { ok: true, httpStatus: 200, bytes: b.length, sha256: createHash("sha256").update(b).digest("hex"), quickXor: quickXorBase64(b), contentType: "application/pdf", isBinary: true, ms: 1 };
      },
    });
    assert.equal(st2.filesUploaded, 3);
    assert.equal(st2.filesDeduped, 1);
  });
});

// ── exportTicket im Archiv-Modus (Stub-Datasec) ──
const idx = (cid: string, betreff: string, att = "0") =>
  `<document collectid="${cid}" filetype="PDF"><page no="1"><index name="BETREFF">${betreff}</index><index name="COLLECTID">${cid}</index><index name="CREATE_BY">0032ms</index><index name="CREATE_ON">2026-11-19</index><index name="EINGANGSKANAL">EMAIL</index><index name="ATTACHMENTCOUNT">${att}</index><index name="TICKETID">T1</index></page></document>`;

function stub(nDocs: number): Partial<ExportDeps> {
  const docs = Array.from({ length: nDocs }, (_, i) => idx(`2026111908${String(i).padStart(4, "0")}0032MS${i}`, i === 0 ? "AW_ Mängelmeldung Hibatollah Salim-Abdallah Meerkamp 27 45327 Essen" : `Dok ${i}`, i === 0 ? "2" : "0")).join("");
  return {
    ticketByNr: async () => ({ ok: true, ticket: { ticketid: "T1", ticketnr: "32-261119-00001", subject: "s", keyword: "k", category: "c", state: "Geschlossen", create_on: "2026-11-19 08:00:00", update_on: "2026-11-20 10:00:00", create_by: "0032webk" } }),
    ticketDetail: async () => ({ ok: false, ticket: null }),
    notes: async () => ({ ok: true, json: { SUCCESS: true, ANOTES: [] } }),
    chat: async () => ({ ok: false, json: null }),
    stateHist: async () => ({ ok: true, json: { SUCCESS: true, DATA: { ROWCOUNT: "0", ROWS: [] } } }),
    links: async () => ({ ok: true, json: { SUCCESS: true, DATA: { ROWS: [] } } }),
    processFields: async () => ({ ok: true, json: { SUCCESS: true, DATA: [] } }),
    searchDocs: async ({ documentType, field }) => {
      if (documentType === "TICKETANLAGEN") return { ok: true, httpStatus: 200, text: `<documents total="${nDocs}">${docs}</documents>` };
      if (documentType === "ATTACHMENTS" && field === "ORIG_COLLECTID")
        return { ok: true, httpStatus: 200, text: `<documents total="2"><document collectid="A1"><page><index name="COLLECTID">A1</index><index name="FILENAME">ARBEITSSCHEIN_MAENGELMELDUNG_HIBATOLLAH_SALIM_AB_2025-10-21 (1).PDF</index></page></document><document collectid="L1"><page><index name="COLLECTID">L1</index><index name="FILENAME">image001.png</index></page></document></documents>` };
      return { ok: false, httpStatus: 404, text: "" };
    },
    fetchDoc: async ({ collectid }) => (collectid === "L1" ? { ok: true, bytes: Buffer.alloc(4164, 1), contentType: "image/png" } : { ok: true, bytes: Buffer.from(`%PDF-1.4 ${collectid}`), contentType: "application/pdf" }),
    pdfText: async (b) => ({ text: `Text ${b.toString().slice(9, 20)} IBAN DE89 3704 0044 0532 0130 00`, note: "ok" }),
    profile: async () => null,
    now: () => new Date("2026-12-06T12:00:00Z"),
    histCacheDir: null,
    watchEvents: () => ({ events: [], startedAt: null }),
  };
}

describe("exportTicket – Archiv-Modus", () => {
  it("keine 80-Dokumente-Grenze, Namen mit Endung, texte.md geschwärzt statt .txt, Signaturbild weg", async () => {
    const out = mkdtempSync(join(tmpdir(), "expa-"));
    const r = await exportTicket({ ticketnr: "32-261119-00001", outDir: out, deps: stub(85), textMode: "combined", skipSignatureImages: true });
    assert.ok(r.ok, r.error);
    const d = r.data!;
    assert.equal(d.attachments.length, 85);
    assert.ok(!d.gaps.some((g) => g.includes("maxDocs")));
    const files = readdirSync(join(r.dir!, "anlagen"));
    assert.ok(files.every((f) => /\.(pdf|bin|txt|png)$/.test(f) && !/\s\.\w+$/.test(f)), files.slice(0, 5).join(","));
    assert.ok(!files.some((f) => f.endsWith(".txt")), "keine Einzel-.txt");
    assert.ok(!files.some((f) => f.startsWith(".dl-")), "keine Temp-Dateien");
    const ma = d.attachments[0].mailAttachments;
    assert.match(ma[0].file!, /^anlagen\/01-1_ARBEITSSCHEIN.*\.pdf$/);
    assert.ok(ma[0].file!.length <= 60);
    assert.equal(ma[1].file, null);
    assert.match(String(ma[1].skipped), /Signaturbild/);
    assert.ok(ma[0].quickXor && ma[0].sha256);
    const texte = readFileSync(join(r.dir!, "texte.md"), "utf8");
    assert.ok(texte.includes("## 01-1 · Anhang ARBEITSSCHEIN"));
    assert.ok(!texte.includes("DE89 3704"), "texte.md geschwärzt");
    assert.equal(d.attachments[0].textFile, "texte.md#d01");
  });
  it("includeFiles=false: Originale verworfen, geplanter Name bleibt für Welle 2", async () => {
    const out = mkdtempSync(join(tmpdir(), "expb-"));
    const r = await exportTicket({ ticketnr: "32-261119-00001", outDir: out, deps: stub(2), textMode: "combined", includeFiles: false });
    assert.ok(r.ok);
    assert.equal(readdirSync(join(r.dir!, "anlagen")).length, 0);
    assert.match(String(r.data!.attachments[0].plannedFile), /^anlagen\/01_20261119_AW_ Mängelmeldung.*\.pdf$/);
  });
});
