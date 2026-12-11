/** Pfade und Konfiguration des Archiv-Jobs auf dem Server. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoFile } from "../helpers/envelope.js";
import { DEFAULT_ARCHIVE_CONFIG, type ArchiveConfig, type SelectionEntry } from "./job.js";

export interface GraphTarget {
  tenantId: string;
  clientId: string;
  /** SHA-1-Fingerabdruck des Zertifikats in Cert:\LocalMachine\My (kein Geheimnis, nur Verweis) */
  thumbprint: string;
  thumbprintSha256?: string;
  store?: string;
  driveId: string;
  /** Item-ID des Ordners "John Bothe/Datasec Tickets" */
  rootFolderId: string;
  signerScript?: string;
}

export interface ArchiveFileConfig extends ArchiveConfig {
  autoStart?: boolean;
  graph?: GraphTarget;
}

export function archiveDir(): string {
  return process.env.DATASEC_ARCHIVE_DIR?.trim() || repoFile("archive");
}
export function archiveConfigPath(): string {
  return process.env.DATASEC_ARCHIVE_CONFIG?.trim() || repoFile("archive.json");
}

export function readArchiveConfig(path = archiveConfigPath()): ArchiveFileConfig {
  if (!existsSync(path)) return { ...DEFAULT_ARCHIVE_CONFIG, enabled: false };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\ufeff/, "")) as Partial<ArchiveFileConfig>;
    return { ...DEFAULT_ARCHIVE_CONFIG, ...raw } as ArchiveFileConfig;
  } catch {
    return { ...DEFAULT_ARCHIVE_CONFIG, enabled: false }; // kaputte Datei = aus
  }
}

export function readSelection(path = join(archiveDir(), "auswahl.jsonl")): SelectionEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .replace(/^\ufeff/, "")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SelectionEntry);
}

/** Prüft die Graph-Konfiguration ohne Werte auszugeben. */
export function graphConfigProblems(g: GraphTarget | undefined): string[] {
  if (!g) return ["graph fehlt in archive.json"];
  const miss = (["tenantId", "clientId", "thumbprint", "driveId", "rootFolderId"] as const).filter((k) => !g[k] || String(g[k]).includes("<"));
  return miss.map((k) => `graph.${k} fehlt`);
}
