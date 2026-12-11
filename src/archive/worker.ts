/**
 * Worker-Thread für den Archiv-Job (läuft im DatasecMCP-Dienst, blockiert dessen Event-Loop nicht).
 * Erzwingt Nur-Lesen gegen Datasec: DATASEC_WRITES_ENABLED=false, bevor der Client geladen wird.
 */
import { parentPort } from "node:worker_threads";

process.env.DATASEC_WRITES_ENABLED = "false";

const post = (m: unknown) => parentPort?.postMessage(m);

async function main(): Promise<void> {
  const { runArchive } = await import("./job.js");
  const { archiveDir, readArchiveConfig, readSelection, graphConfigProblems } = await import("./config.js");
  const { GraphUploader, TokenProvider, windowsCertSigner } = await import("./graph.js");
  const { exportTicket } = await import("../ticket-export.js");
  const documents = await import("../documents.js");
  const { repoFile } = await import("../helpers/envelope.js");

  const cfg = readArchiveConfig();
  const problems = graphConfigProblems(cfg.graph);
  if (problems.length) throw new Error(`Archiv-Konfiguration unvollständig: ${problems.join(", ")}`);
  const g = cfg.graph!;
  const dir = archiveDir();
  const selection = readSelection();
  if (!selection.length) throw new Error("Keine Auswahl (archive\\auswahl.jsonl fehlt oder leer)");
  const tokens = new TokenProvider({
    tenantId: g.tenantId,
    clientId: g.clientId,
    thumbprintSha1: g.thumbprint,
    thumbprintSha256: g.thumbprintSha256,
    sign: windowsCertSigner({ thumbprint: g.thumbprint, store: g.store, scriptPath: g.signerScript || repoFile("scripts/archive/sign-assertion.ps1") }),
  });
  // Upload-Sessions im Manifest des Jobs merken (Fortsetzung großer Dateien nach Abbruch)
  let man: import("./manifest.js").Manifest | null = null;
  const up = new GraphUploader({
    token: tokens,
    driveId: g.driveId,
    rootItemId: g.rootFolderId,
    sessionStore: { get: (r) => man?.sessions.get(r)?.uploadUrl, set: (r, u, e) => man?.session(r, u, e) },
  });
  const st = await runArchive({
    workDir: dir,
    selection,
    readConfig: () => readArchiveConfig(),
    exportOne: (o) => exportTicket(o),
    upload: (l, r, e) => up.uploadFile(l, r, e),
    downloadOriginal: (o) => documents.downloadDocumentToFile({ documentType: o.documentType, indexField: "COLLECTID", indexValue: o.collectid, destPath: o.destPath, idleTimeoutMs: 90_000, maxMs: 300_000 }),
    log: (m) => post({ type: "log", m }),
    onManifest: (m) => (man = m),
  });
  post({ type: "done", state: st.state, done: st.done, failed: st.failed });
}

main().catch((e) => {
  post({ type: "error", m: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
});
