/**
 * Start/Stopp des Archiv-Jobs im Dienst. Gesteuert nur über app\archive.json:
 *   enabled=true + autoStart=true → Worker startet (Prüfung alle 5 min, kein Neustart nötig)
 *   enabled=false → Job hält nach den laufenden Tickets an.
 */
import { Worker } from "node:worker_threads";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveConfigPath, archiveDir, graphConfigProblems, readArchiveConfig } from "./config.js";

let worker: Worker | null = null;
let timer: NodeJS.Timeout | null = null;
let lastExit: { at: string; code: number; message?: string } | null = null;

function tick(log: (m: string) => void): void {
  try {
    const cfg = readArchiveConfig();
    if (!cfg.enabled || !cfg.autoStart || worker) return;
    const st = readStatus();
    if (st && st.state === "finished" && st.mode === cfg.mode && JSON.stringify(st.fachgebiete ?? null) === JSON.stringify(cfg.fachgebiete ?? null)) return;
    const problems = graphConfigProblems(cfg.graph);
    if (problems.length) {
      lastExit = { at: new Date().toISOString(), code: -1, message: problems.join(", ") };
      return;
    }
    const file = fileURLToPath(new URL("./worker.js", import.meta.url));
    worker = new Worker(file, { env: { ...process.env, DATASEC_WRITES_ENABLED: "false" } });
    log("[archiv] Worker gestartet");
    worker.on("message", (m: { type: string; m?: string }) => {
      if (m.type === "log" || m.type === "error") log(`[archiv] ${m.m}`);
      if (m.type === "error") lastExit = { at: new Date().toISOString(), code: 1, message: m.m };
    });
    worker.on("error", (e) => {
      lastExit = { at: new Date().toISOString(), code: 1, message: e.message };
      log(`[archiv] Worker-Fehler: ${e.message}`);
    });
    worker.on("exit", (code) => {
      lastExit = { at: new Date().toISOString(), code, message: lastExit?.message };
      worker = null;
    });
  } catch (e) {
    log(`[archiv] Start-Prüfung fehlgeschlagen: ${String(e)}`);
  }
}

export function startArchiveScheduler(log: (m: string) => void = (m) => console.error(m)): void {
  if (timer) return;
  const t = setTimeout(() => tick(log), 60_000);
  t.unref?.();
  timer = setInterval(() => tick(log), 5 * 60_000);
  timer.unref?.();
}

export function stopArchiveScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
  void worker?.terminate();
  worker = null;
}

export function readStatus(): (Record<string, unknown> & { state?: string; mode?: string; fachgebiete?: number[] }) | null {
  const p = join(archiveDir(), "status.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/** Status für das MCP-Tool – ohne IDs/Fingerabdrücke. */
export function archiveStatus(): Record<string, unknown> {
  const cfg = readArchiveConfig();
  const { graph, ...rest } = cfg;
  return {
    configFile: archiveConfigPath(),
    configFileExists: existsSync(archiveConfigPath()),
    dir: archiveDir(),
    config: rest,
    graphConfigured: graphConfigProblems(graph).length === 0,
    graphProblems: graphConfigProblems(graph),
    workerRunning: !!worker,
    lastExit,
    status: readStatus(),
  };
}
