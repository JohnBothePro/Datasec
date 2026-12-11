/**
 * Archiv-Job: exportiert ausgewählte Tickets aus Datasec (nur lesend) und lädt sie per Graph in
 * "John Bothe/Datasec Tickets/<NN Fachgebiet>/<Schlagwort>/<Ticketnr>/".
 *
 * Welle 1: ticket.json, timeline.md, texte.md   ·   Welle 2: Original-Anhänge (Dedupe per SHA-256, auch über Tickets)
 * Modus "both": beide Wellen in einem Durchgang (Originale werden nur einmal aus Datasec geholt; Welle 1 zuerst).
 * Modus "wave1": nur Welle 1, Originale werden verworfen und im Manifest für später vorgemerkt.
 * Modus "wave2": nur vorgemerkte Originale nachholen.
 * Lokale Dateien werden erst nach geprüftem Upload (QuickXorHash + Größe) gelöscht. Fortsetzung über manifest.jsonl.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TicketExport, ExportTicketOptions } from "../ticket-export.js";
import type { DownloadResult } from "./download.js";
import { AdaptiveLimiter } from "./limiter.js";
import { Manifest } from "./manifest.js";
import { cleanSegment, isSignatureImage, checkRemotePath } from "./names.js";
import { quickXorFile } from "./quickxor.js";
import type { UploadResult } from "./graph.js";

export interface SelectionEntry {
  ticketid: string;
  ticketnr: string;
  nr: number; // Fachgebiet-Nummer 1..13
  fachgebiet: string;
  keyword: string;
  create_on?: string;
  path?: string;
}

export interface ArchiveConfig {
  enabled: boolean;
  mode: "both" | "wave1" | "wave2";
  /** nur diese Fachgebiete (Nummern), leer = alle */
  fachgebiete?: number[];
  /** max. Tickets in diesem Lauf (Pilot), 0 = alle */
  limit?: number;
  concurrency?: { start?: number; min?: number; max?: number };
  uploadConcurrency?: number;
  skipSignatureImages?: boolean;
  /** Export pausiert, solange mehr als so viele Bytes lokal auf Upload warten (Default 20 GB) */
  maxLocalBytes?: number;
  maxAttempts?: number;
  /** Datasec-Statushistorie (Tage) je Ticket */
  maxHistoryDays?: number;
  /** Länge des Präfixes vor dem Wurzelordner in SharePoint (für die 400-Zeichen-Prüfung) */
  remotePrefixLength?: number;
}

export const DEFAULT_ARCHIVE_CONFIG: ArchiveConfig = {
  enabled: false,
  mode: "both",
  fachgebiete: [1],
  limit: 0,
  concurrency: { start: 4, min: 1, max: 4 },
  uploadConcurrency: 4,
  skipSignatureImages: true,
  maxLocalBytes: 20 * 1024 ** 3,
  maxAttempts: 3,
  maxHistoryDays: 400,
  remotePrefixLength: "/personal/j_bothe_grundundgruen_de/Documents/John Bothe/Datasec Tickets/".length,
};

export interface ArchiveDeps {
  workDir: string;
  selection: SelectionEntry[];
  readConfig(): ArchiveConfig;
  exportOne(o: ExportTicketOptions): Promise<{ ok: boolean; dir: string | null; data: TicketExport | null; error?: string }>;
  upload(localPath: string, remote: string, expect: { quickXor: string; size: number }): Promise<UploadResult>;
  /** Welle 2 (Modus wave2): Original erneut aus Datasec holen */
  downloadOriginal?(o: { documentType: string; collectid: string; destPath: string }): Promise<DownloadResult>;
  log?(m: string): void;
  /** Manifest an den Aufrufer geben (z. B. für Upload-Sessions des Graph-Uploaders) */
  onManifest?(m: Manifest): void;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
}

export interface ArchiveStatus {
  state: "running" | "stopped" | "finished" | "error";
  startedAt: string;
  updatedAt: string;
  mode: string;
  fachgebiete?: number[];
  exportLimit: number;
  uploadLimit: number;
  runningExports: number;
  queued: number;
  done: number;
  failed: number;
  skippedDone: number;
  filesUploaded: number;
  filesDeduped: number;
  filesSkipped: number;
  bytesUploaded: number;
  localBytesPending: number;
  avgExportMs: number | null;
  avgUploadMsPerFile: number | null;
  ticketsPerHour: number | null;
  lastError: string | null;
  limiterEvents: Array<{ at: string; limit: number; reason: string }>;
  stopReason?: string;
}

interface PlannedFile {
  local: string;
  remote: string;
  wave: 1 | 2;
  sha256?: string;
  quickXor?: string;
  bytes: number;
  dedupeOf?: string;
}

/** Remote-Ordner eines Tickets (relativ zum Wurzelordner "Datasec Tickets"). */
export function remoteDirFor(e: SelectionEntry): string {
  const fg = `${String(e.nr).padStart(2, "0")} ${cleanSegment(e.fachgebiet, 60)}`;
  return `${fg}/${cleanSegment(e.keyword, 80, "ohne Schlagwort")}/${cleanSegment(e.ticketnr, 40)}`;
}

function avgCallMs(d: TicketExport | null): number | undefined {
  const cs = d?.callStats;
  if (!cs) return undefined;
  let n = 0;
  let ms = 0;
  for (const [k, v] of Object.entries(cs)) {
    if (k === "pdfText" || k === "downloadDoc" || k === "fetchDoc") continue; // Größenabhängig – nicht als Lastsignal
    n += v.n;
    ms += v.ms;
  }
  return n ? ms / n : undefined;
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const INDEX_HEADER = ["ticketnr", "ticketid", "schlagwort", "erstellt", "geschlossen", "dauer_h", "postkorb", "mails_ein", "mails_aus", "dokumente", "dateien", "bytes", "bankdaten_in_originalen", "ordner"] as const;

export async function runArchive(deps: ArchiveDeps): Promise<ArchiveStatus> {
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  mkdirSync(deps.workDir, { recursive: true });
  const ticketsDir = join(deps.workDir, "tickets");
  const tmpDir = join(deps.workDir, "tmp");
  mkdirSync(ticketsDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  const manifest = new Manifest(join(deps.workDir, "manifest.jsonl"), now);
  deps.onManifest?.(manifest);
  const indexRowsFile = join(deps.workDir, "index-rows.jsonl");
  let cfg = { ...DEFAULT_ARCHIVE_CONFIG, ...deps.readConfig() };
  const c = { ...DEFAULT_ARCHIVE_CONFIG.concurrency, ...(cfg.concurrency ?? {}) };
  const exportLimiter = new AdaptiveLimiter({ start: c.start ?? 4, min: c.min ?? 1, max: c.max ?? 4, now: () => now().getTime() });
  const uploadLimiter = new AdaptiveLimiter({ start: cfg.uploadConcurrency ?? 4, min: 1, max: cfg.uploadConcurrency ?? 4, recoverAfter: 50, now: () => now().getTime() });
  const st: ArchiveStatus = {
    state: "running",
    startedAt: now().toISOString(),
    updatedAt: now().toISOString(),
    mode: cfg.mode,
    fachgebiete: cfg.fachgebiete,
    exportLimit: exportLimiter.limit,
    uploadLimit: uploadLimiter.limit,
    runningExports: 0,
    queued: 0,
    done: 0,
    failed: 0,
    skippedDone: 0,
    filesUploaded: 0,
    filesDeduped: 0,
    filesSkipped: 0,
    bytesUploaded: 0,
    localBytesPending: 0,
    avgExportMs: null,
    avgUploadMsPerFile: null,
    ticketsPerHour: null,
    lastError: null,
    limiterEvents: [],
  };
  let exportMsSum = 0;
  let exportN = 0;
  let uploadMsSum = 0;
  let uploadN = 0;
  const t0 = now().getTime();
  const touchedKeywordDirs = new Set<string>();

  const writeStatus = () => {
    st.updatedAt = now().toISOString();
    st.exportLimit = exportLimiter.limit;
    st.uploadLimit = uploadLimiter.limit;
    st.runningExports = exportLimiter.running;
    st.avgExportMs = exportN ? Math.round(exportMsSum / exportN) : null;
    st.avgUploadMsPerFile = uploadN ? Math.round(uploadMsSum / uploadN) : null;
    const h = (now().getTime() - t0) / 3_600_000;
    st.ticketsPerHour = h > 0 && st.done ? Math.round(st.done / h) : null;
    st.limiterEvents = [...exportLimiter.events.map((e) => ({ ...e, kind: "export" })), ...uploadLimiter.events.map((e) => ({ ...e, kind: "upload" }))]
      .sort((a, b) => a.at - b.at)
      .slice(-10)
      .map((e) => ({ at: new Date(e.at).toISOString(), limit: e.limit, reason: `${e.kind}: ${e.reason}` }));
    try {
      writeFileSync(join(deps.workDir, "status.json"), JSON.stringify(st, null, 2), "utf8");
    } catch {
      /* Status optional */
    }
  };

  /** Eine Datei hochladen (mit Upload-Drossel), prüfen, erst dann lokal löschen. */
  const uploadOne = async (f: PlannedFile, ticketnr: string): Promise<boolean> => {
    if (manifest.isFileDone(f.remote)) {
      rmSync(f.local, { force: true });
      return true;
    }
    const qx = f.quickXor ?? (await quickXorFile(f.local));
    await uploadLimiter.acquire();
    const s = now().getTime();
    let r: UploadResult;
    try {
      const wait = uploadLimiter.pauseMs();
      if (wait) await sleep(wait);
      r = await deps.upload(f.local, f.remote, { quickXor: qx, size: f.bytes });
    } finally {
      uploadLimiter.release();
    }
    uploadLimiter.report({ ok: r.ok, throttled: r.throttled, retryAfterMs: r.retryAfterMs });
    uploadMsSum += now().getTime() - s;
    uploadN++;
    if (r.ok) {
      manifest.file({ ticketnr, remote: f.remote, wave: f.wave, status: "uploaded", bytes: f.bytes, sha256: f.sha256, quickXor: qx, itemId: r.itemId });
      st.filesUploaded++;
      st.bytesUploaded += f.bytes;
      rmSync(f.local, { force: true });
      st.localBytesPending = Math.max(0, st.localBytesPending - f.bytes);
      return true;
    }
    manifest.file({ ticketnr, remote: f.remote, wave: f.wave, status: "failed", bytes: f.bytes, sha256: f.sha256, error: r.error });
    if (f.sha256 && manifest.inFlight.get(f.sha256) === f.remote) manifest.inFlight.delete(f.sha256);
    st.lastError = `${f.remote}: ${r.error}`;
    return false;
  };

  const processTicket = async (e: SelectionEntry, mode: ArchiveConfig["mode"]): Promise<void> => {
    const remoteDir = remoteDirFor(e);
    const s = now().getTime();
    let res: Awaited<ReturnType<ArchiveDeps["exportOne"]>>;
    try {
      res = await deps.exportOne({
        ticketid: e.ticketid,
        ticketnr: e.ticketnr,
        outDir: ticketsDir,
        includeFiles: mode === "both",
        textMode: "combined",
        skipSignatureImages: cfg.skipSignatureImages !== false,
        maxHistoryDays: cfg.maxHistoryDays,
      });
    } catch (err) {
      res = { ok: false, dir: null, data: null, error: String(err) };
    } finally {
      exportLimiter.release();
    }
    const ms = now().getTime() - s;
    exportLimiter.report({ ok: res.ok, avgCallMs: avgCallMs(res.data) });
    if (!res.ok || !res.data || !res.dir) {
      manifest.ticket(e.ticketnr, "failed", { error: res.error ?? "Export fehlgeschlagen", ms });
      st.failed++;
      st.lastError = `${e.ticketnr}: ${res.error}`;
      if (res.dir) rmSync(res.dir, { recursive: true, force: true });
      return;
    }
    exportMsSum += ms;
    exportN++;
    const d = res.data;
    const dir = res.dir;
    // Dateien planen: Welle 2 (Originale) mit Dedupe über alle Tickets
    const wave2: PlannedFile[] = [];
    const skipped: Array<{ file: string; reason: string }> = [];
    const archFiles: Array<{ datei: string; remote: string; sha256?: string; bytes: number; dedupeOf?: string }> = [];
    const plan = (rel: string, sha?: string, qx?: string, bytes = 0) => {
      const remote = `${remoteDir}/${rel}`;
      const dup = manifest.dedupeTarget(sha, remote);
      if (dup) {
        rmSync(join(dir, rel), { force: true });
        manifest.file({ ticketnr: e.ticketnr, remote, wave: 2, status: "deduped", bytes, sha256: sha, dedupeOf: dup });
        st.filesDeduped++;
        archFiles.push({ datei: rel, remote: dup, sha256: sha, bytes, dedupeOf: dup });
        return;
      }
      if (sha) manifest.inFlight.set(sha, remote);
      wave2.push({ local: join(dir, rel), remote, wave: 2, sha256: sha, quickXor: qx, bytes });
      archFiles.push({ datei: rel, remote, sha256: sha, bytes });
    };
    for (const a of d.attachments) {
      if (mode === "both" && a.file) plan(a.file, a.sha256, a.quickXor, a.bytes);
      else if (mode === "wave1" && a.plannedFile) manifest.doc({ ticketnr: e.ticketnr, documentType: a.documentType, collectid: a.collectid, remote: `${remoteDir}/${a.plannedFile}`, sha256: a.sha256, bytes: a.bytes });
      for (const m of a.mailAttachments) {
        if (m.skipped) {
          skipped.push({ file: m.filename, reason: m.skipped });
          continue;
        }
        if (mode === "both" && m.file) plan(m.file, m.sha256, m.quickXor, m.bytes);
        else if (mode === "wave1" && m.plannedFile) manifest.doc({ ticketnr: e.ticketnr, documentType: "ATTACHMENTS", collectid: m.collectid, remote: `${remoteDir}/${m.plannedFile}`, sha256: m.sha256, bytes: m.bytes });
      }
    }
    st.filesSkipped += skipped.length;
    // ticket.json um Archiv-Angaben ergänzen (Zielpfade, Dedupe-Verweise, weggelassene Signaturbilder)
    const tjPath = join(dir, "ticket.json");
    try {
      const tj = JSON.parse(readFileSync(tjPath, "utf8")) as Record<string, unknown>;
      tj.archiv = { ordner: remoteDir, modus: mode, dateien: archFiles, weggelassen: skipped, hinweis: "Dedupe: identische Anlagen liegen nur einmal im Archiv; dedupeOf zeigt auf das Original." };
      writeFileSync(tjPath, JSON.stringify(tj, null, 2), "utf8");
    } catch (err) {
      st.lastError = `${e.ticketnr}: ticket.json nicht ergänzt: ${String(err)}`;
    }
    const wave1: PlannedFile[] = ["ticket.json", "timeline.md", "texte.md"]
      .filter((f) => existsSync(join(dir, f)))
      .map((f) => ({ local: join(dir, f), remote: `${remoteDir}/${f}`, wave: 1 as const, bytes: statSync(join(dir, f)).size }));
    const all = [...wave1, ...wave2];
    for (const f of all) {
      const chk = checkRemotePath(f.remote, cfg.remotePrefixLength ?? 0);
      if (!chk.ok) st.lastError = `${f.remote}: Pfad ${chk.length} Zeichen > 400`;
    }
    const pending = all.reduce((x, f) => x + f.bytes, 0);
    st.localBytesPending += pending;
    // Welle 1 zuerst, dann Welle 2
    const ok1 = (await Promise.all(wave1.map((f) => uploadOne(f, e.ticketnr)))).every(Boolean);
    const ok2 = (await Promise.all(wave2.map((f) => uploadOne(f, e.ticketnr)))).every(Boolean);
    const filesN = all.length;
    const bytesN = pending;
    if (ok1 && ok2) {
      manifest.ticket(e.ticketnr, mode === "wave1" ? "wave1_done" : "done", { files: filesN, bytes: bytesN, ms: now().getTime() - s });
      st.done++;
      rmSync(dir, { recursive: true, force: true });
      const z = (d.summary.zaehler ?? {}) as Record<string, number>;
      appendFileSync(
        indexRowsFile,
        JSON.stringify({
          dir: remoteDir.split("/").slice(0, 2).join("/"),
          row: {
            ticketnr: d.ticketnr,
            ticketid: d.ticketid,
            schlagwort: e.keyword,
            erstellt: e.create_on ?? "",
            geschlossen: d.summary.geschlossenAm ?? "",
            dauer_h: d.summary.dauerStunden ?? "",
            postkorb: (d.context as Record<string, unknown>).postkorb ?? "",
            mails_ein: z.mailsEin ?? "",
            mails_aus: z.mailsAus ?? "",
            dokumente: z.dokumente ?? "",
            dateien: filesN,
            bytes: bytesN,
            bankdaten_in_originalen: d.containsBankData ? "JA" : "nein",
            ordner: remoteDir,
          },
        }) + "\n",
        "utf8"
      );
      touchedKeywordDirs.add(remoteDir.split("/").slice(0, 2).join("/"));
    } else {
      manifest.ticket(e.ticketnr, "failed", { error: st.lastError ?? "Upload fehlgeschlagen", files: filesN, bytes: bytesN });
      st.failed++;
      // lokale Reste bleiben bis zum nächsten Versuch; bereits hochgeladene Dateien werden dann übersprungen
    }
  };

  /** index.csv je Schlagwort + Übersicht je Fachgebiet erzeugen und hochladen. */
  const writeIndexes = async (): Promise<void> => {
    if (!touchedKeywordDirs.size || !existsSync(indexRowsFile)) return;
    const rows = readFileSync(indexRowsFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as { dir: string; row: Record<string, unknown> };
        } catch {
          return null;
        }
      })
      .filter((x): x is { dir: string; row: Record<string, unknown> } => !!x);
    const byDir = new Map<string, Map<string, Record<string, unknown>>>();
    for (const r of rows) {
      const m = byDir.get(r.dir) ?? new Map();
      m.set(String(r.row.ticketnr), r.row);
      byDir.set(r.dir, m);
    }
    const fgTouched = new Set<string>();
    for (const kd of touchedKeywordDirs) {
      const m = byDir.get(kd);
      if (!m) continue;
      const lines = [INDEX_HEADER.join(";"), ...[...m.values()].sort((a, b) => String(a.erstellt).localeCompare(String(b.erstellt))).map((r) => INDEX_HEADER.map((k) => csvCell(r[k])).join(";"))];
      const local = join(tmpDir, `index-${Buffer.from(kd).toString("hex").slice(0, 40)}.csv`);
      writeFileSync(local, "\ufeff" + lines.join("\r\n") + "\r\n", "utf8");
      const remote = `${kd}/index.csv`;
      manifest.files.delete(remote); // Index wird bei jedem Lauf ersetzt
      await uploadOne({ local, remote, wave: 1, bytes: statSync(local).size }, "_index");
      fgTouched.add(kd.split("/")[0]);
    }
    for (const fg of fgTouched) {
      const kws = [...byDir.entries()].filter(([k]) => k.startsWith(`${fg}/`));
      const total = kws.reduce((a, [, m]) => a + m.size, 0);
      const md = [
        `# ${fg}`,
        "",
        `Stand: ${now().toISOString().slice(0, 16).replace("T", " ")} UTC · ${total} Tickets in ${kws.length} Schlagworten`,
        "",
        "| Schlagwort | Tickets | Dateien | MB | mit Bankdaten in Originalen |",
        "|---|---:|---:|---:|---:|",
        ...kws
          .sort((a, b) => b[1].size - a[1].size)
          .map(([k, m]) => {
            const v = [...m.values()];
            const files = v.reduce((a, r) => a + Number(r.dateien || 0), 0);
            const mb = v.reduce((a, r) => a + Number(r.bytes || 0), 0) / 1e6;
            const bank = v.filter((r) => r.bankdaten_in_originalen === "JA").length;
            return `| ${k.split("/")[1]} | ${m.size} | ${files} | ${mb.toFixed(1)} | ${bank} |`;
          }),
        "",
        "Je Schlagwort-Ordner: index.csv (alle Tickets). Je Ticket: ticket.json, timeline.md, texte.md (geschwärzt), anlagen/ (Originale, können Bankdaten enthalten).",
      ].join("\n");
      const local = join(tmpDir, `uebersicht-${fg.slice(0, 2)}.md`);
      writeFileSync(local, md, "utf8");
      const remote = `${fg}/00 Übersicht.md`;
      manifest.files.delete(remote);
      await uploadOne({ local, remote, wave: 1, bytes: statSync(local).size }, "_index");
    }
    touchedKeywordDirs.clear();
  };

  const statusTimer = setInterval(writeStatus, 15_000);
  statusTimer.unref?.();
  try {
    if (cfg.mode === "wave2") {
      await runWave2(deps, manifest, uploadOne, cfg, st, tmpDir, exportLimiter, writeStatus, log);
    } else {
      const fg = new Set(cfg.fachgebiete ?? []);
      const queue = deps.selection.filter((e) => !fg.size || fg.has(e.nr));
      st.queued = queue.length;
      const running = new Set<Promise<void>>();
      let started = 0;
      let sinceIndex = 0;
      for (const e of queue) {
        cfg = { ...DEFAULT_ARCHIVE_CONFIG, ...deps.readConfig() };
        if (!cfg.enabled) {
          st.stopReason = "enabled=false in archive.json";
          break;
        }
        if (cfg.limit && started >= cfg.limit) {
          st.stopReason = `limit ${cfg.limit} erreicht`;
          break;
        }
        const t = manifest.tickets.get(e.ticketnr);
        if (t && (t.status === "done" || t.status === "skipped" || (cfg.mode === "wave1" && t.status === "wave1_done"))) {
          st.skippedDone++;
          st.queued--;
          continue;
        }
        if (t && t.status === "failed" && t.attempts >= (cfg.maxAttempts ?? 3)) {
          st.skippedDone++;
          st.queued--;
          continue;
        }
        while (st.localBytesPending > (cfg.maxLocalBytes ?? DEFAULT_ARCHIVE_CONFIG.maxLocalBytes!) && running.size) await Promise.race(running);
        const pause = exportLimiter.pauseMs();
        if (pause) await sleep(pause);
        await exportLimiter.acquire();
        started++;
        st.queued--;
        const p: Promise<void> = processTicket(e, cfg.mode)
          .catch((err) => {
            st.failed++;
            st.lastError = `${e.ticketnr}: ${String(err)}`;
          })
          .finally(() => running.delete(p));
        running.add(p);
        if (++sinceIndex >= 200) {
          sinceIndex = 0;
          await writeIndexes().catch((err) => (st.lastError = `Index: ${String(err)}`));
        }
        if (started % 20 === 0) writeStatus();
      }
      await Promise.all(running);
      await writeIndexes().catch((err) => (st.lastError = `Index: ${String(err)}`));
    }
    st.state = st.stopReason ? "stopped" : "finished";
  } catch (err) {
    st.state = "error";
    st.lastError = String(err);
    log(`[archiv] Fehler: ${String(err)}`);
  } finally {
    clearInterval(statusTimer);
    writeStatus();
  }
  log(`[archiv] ${st.state}: ${st.done} fertig, ${st.failed} Fehler, ${st.filesUploaded} Dateien, ${(st.bytesUploaded / 1e9).toFixed(2)} GB`);
  return st;
}

/** Welle 2 nachholen: vorgemerkte Originale aus Datasec laden, Dedupe, hochladen. */
async function runWave2(
  deps: ArchiveDeps,
  manifest: Manifest,
  uploadOne: (f: PlannedFile, ticketnr: string) => Promise<boolean>,
  cfgIn: ArchiveConfig,
  st: ArchiveStatus,
  tmpDir: string,
  limiter: AdaptiveLimiter,
  writeStatus: () => void,
  log: (m: string) => void
): Promise<void> {
  if (!deps.downloadOriginal) throw new Error("Welle 2 braucht downloadOriginal");
  const docs = [...manifest.docs.values()].filter((d) => !manifest.isFileDone(d.remote));
  st.queued = docs.length;
  const running = new Set<Promise<void>>();
  let i = 0;
  for (const d of docs) {
    const cfg = { ...cfgIn, ...deps.readConfig() };
    if (!cfg.enabled) {
      st.stopReason = "enabled=false in archive.json";
      break;
    }
    await limiter.acquire();
    st.queued--;
    const local = join(tmpDir, `w2-${i++}`);
    const p: Promise<void> = (async () => {
      let r: DownloadResult;
      try {
        r = await deps.downloadOriginal!({ documentType: d.documentType, collectid: d.collectid, destPath: local });
      } finally {
        limiter.release();
      }
      limiter.report({ ok: r.ok });
      if (!r.ok) {
        manifest.file({ ticketnr: d.ticketnr, remote: d.remote, wave: 2, status: "failed", error: r.error });
        st.lastError = `${d.remote}: ${r.error}`;
        return;
      }
      const name = d.remote.split("/").pop() ?? "";
      if (cfg.skipSignatureImages !== false && isSignatureImage(name.replace(/^\d+-\d+_/, ""), r.bytes)) {
        rmSync(local, { force: true });
        manifest.file({ ticketnr: d.ticketnr, remote: d.remote, wave: 2, status: "skipped", bytes: r.bytes, reason: "Signaturbild" });
        st.filesSkipped++;
        return;
      }
      const dup = manifest.dedupeTarget(r.sha256 ?? undefined, d.remote);
      if (dup) {
        rmSync(local, { force: true });
        manifest.file({ ticketnr: d.ticketnr, remote: d.remote, wave: 2, status: "deduped", bytes: r.bytes, sha256: r.sha256 ?? undefined, dedupeOf: dup });
        st.filesDeduped++;
        return;
      }
      if (r.sha256) manifest.inFlight.set(r.sha256, d.remote);
      st.localBytesPending += r.bytes;
      await uploadOne({ local, remote: d.remote, wave: 2, sha256: r.sha256 ?? undefined, quickXor: r.quickXor ?? undefined, bytes: r.bytes }, d.ticketnr);
    })()
      .catch((err) => {
        st.lastError = `${d.remote}: ${String(err)}`;
      })
      .finally(() => running.delete(p));
    running.add(p);
    if (i % 50 === 0) writeStatus();
  }
  await Promise.all(running);
  log(`[archiv] Welle 2: ${st.filesUploaded} hochgeladen, ${st.filesDeduped} Dubletten, ${st.filesSkipped} Signaturbilder`);
}
