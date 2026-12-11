/**
 * Manifest (append-only JSONL) für Fortsetzung nach Abbruch.
 * Jede Zeile ist ein Ereignis; beim Start wird der Zustand daraus rekonstruiert.
 * Kaputte letzte Zeile (Absturz mitten im Schreiben) wird ignoriert.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type FileStatus = "uploaded" | "deduped" | "skipped" | "failed";
export type TicketStatus = "wave1_done" | "done" | "failed" | "skipped";

export interface ManifestFile {
  ticketnr: string;
  remote: string; // Pfad relativ zum Archiv-Wurzelordner
  wave: 1 | 2;
  status: FileStatus;
  bytes?: number;
  sha256?: string;
  quickXor?: string;
  itemId?: string;
  dedupeOf?: string;
  reason?: string;
  error?: string;
}

/** Original eines Dokuments für Welle 2 (falls die Originale später erneut abgerufen werden). */
export interface ManifestDoc {
  ticketnr: string;
  documentType: string;
  collectid: string;
  remote: string;
  sha256?: string;
  bytes?: number;
}

export type ManifestEvent =
  | ({ t: "file"; at: string } & ManifestFile)
  | ({ t: "doc"; at: string } & ManifestDoc)
  | { t: "ticket"; at: string; ticketnr: string; status: TicketStatus; error?: string; files?: number; bytes?: number; ms?: number }
  | { t: "session"; at: string; remote: string; uploadUrl: string | null; expires?: string };

export class Manifest {
  readonly tickets = new Map<string, { status: TicketStatus; error?: string; attempts: number }>();
  readonly files = new Map<string, ManifestFile>(); // key = remote
  /** sha256 → remote des ersten erfolgreich hochgeladenen Exemplars */
  readonly bySha = new Map<string, string>();
  readonly sessions = new Map<string, { uploadUrl: string; expires?: string }>();
  readonly docs = new Map<string, ManifestDoc>(); // key = remote
  /** sha256, deren Upload gerade läuft (Dedupe gegen parallele Tickets) */
  readonly inFlight = new Map<string, string>();
  corruptLines = 0;

  constructor(readonly path: string, private readonly clock: () => Date = () => new Date()) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) this.replay(readFileSync(path, "utf8"));
  }

  private replay(text: string): void {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: ManifestEvent;
      try {
        e = JSON.parse(line) as ManifestEvent;
      } catch {
        this.corruptLines++;
        continue;
      }
      this.apply(e);
    }
  }

  private apply(e: ManifestEvent): void {
    if (e.t === "ticket") {
      const prev = this.tickets.get(e.ticketnr);
      this.tickets.set(e.ticketnr, { status: e.status, error: e.error, attempts: (prev?.attempts ?? 0) + (e.status === "failed" ? 1 : 0) });
    } else if (e.t === "file") {
      const { t: _t, at: _a, ...f } = e;
      this.files.set(f.remote, f);
      if (f.status === "uploaded" && f.sha256 && !this.bySha.has(f.sha256)) this.bySha.set(f.sha256, f.remote);
      if (f.status === "uploaded") this.sessions.delete(f.remote);
    } else if (e.t === "session") {
      if (e.uploadUrl) this.sessions.set(e.remote, { uploadUrl: e.uploadUrl, expires: e.expires });
      else this.sessions.delete(e.remote);
    } else if (e.t === "doc") {
      const { t: _t, at: _a, ...d } = e;
      this.docs.set(d.remote, d);
    }
  }

  private write(e: ManifestEvent): void {
    appendFileSync(this.path, JSON.stringify(e) + "\n", "utf8");
    this.apply(e);
  }

  private stamp(): string {
    return this.clock().toISOString();
  }

  ticket(ticketnr: string, status: TicketStatus, extra: { error?: string; files?: number; bytes?: number; ms?: number } = {}): void {
    this.write({ t: "ticket", at: this.stamp(), ticketnr, status, ...extra });
  }
  file(f: ManifestFile): void {
    this.write({ t: "file", at: this.stamp(), ...f });
  }
  doc(d: ManifestDoc): void {
    this.write({ t: "doc", at: this.stamp(), ...d });
  }
  session(remote: string, uploadUrl: string | null, expires?: string): void {
    this.write({ t: "session", at: this.stamp(), remote, uploadUrl, expires });
  }

  isFileDone(remote: string): boolean {
    const f = this.files.get(remote);
    return !!f && (f.status === "uploaded" || f.status === "deduped" || f.status === "skipped");
  }

  /** Wurde dieser Inhalt schon (oder wird er gerade) hochgeladen? Liefert den Zielpfad des Originals. */
  dedupeTarget(sha256: string | undefined, selfRemote: string): string | null {
    if (!sha256) return null;
    const done = this.bySha.get(sha256);
    if (done && done !== selfRemote) return done;
    const fly = this.inFlight.get(sha256);
    if (fly && fly !== selfRemote) return fly;
    return null;
  }

  counts(): Record<string, number> {
    const c: Record<string, number> = {};
    for (const t of this.tickets.values()) c[`ticket_${t.status}`] = (c[`ticket_${t.status}`] ?? 0) + 1;
    for (const f of this.files.values()) c[`file_${f.status}`] = (c[`file_${f.status}`] ?? 0) + 1;
    c.bytes_uploaded = [...this.files.values()].filter((f) => f.status === "uploaded").reduce((a, f) => a + (f.bytes ?? 0), 0);
    return c;
  }
}
