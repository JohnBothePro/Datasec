/**
 * Datei-/Ordnernamen für Windows + SharePoint/OneDrive: kurz, Endung bleibt erhalten,
 * keine verbotenen Zeichen, kein Punkt/Leerzeichen am Ende, keine reservierten Namen.
 */

/** In SharePoint/OneDrive und Windows unzulässig: " * : < > ? / \ | sowie Steuerzeichen. */
const INVALID = /["*:<>?/\\|\u0000-\u001f\u007f]/g;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|desktop\.ini|_vti_)$/i;

/** Ein Pfadsegment (Ordner- oder Dateiname ohne Endungslogik) bereinigen und kürzen. */
export function cleanSegment(raw: string, max = 60, fallback = "_"): string {
  let s = (raw ?? "")
    .normalize("NFC")
    .replace(INVALID, "-")
    .replace(/[\s\u00a0]+/g, " ")
    .replace(/-{2,}/g, "-")
    .trim();
  s = s.replace(/^~\$/, "").replace(/^\.+/, "");
  if (s.length > max) s = s.slice(0, max);
  s = s.replace(/[\s.]+$/g, "").trim();
  if (!s || RESERVED.test(s)) s = s ? `_${s}` : fallback;
  return s;
}

/** Endung (ohne Punkt, klein) aus einem Dateinamen, nur wenn plausibel (1–8 alnum). */
export function extOf(name: string): string {
  const m = (name ?? "").trim().match(/\.([A-Za-z0-9]{1,8})$/);
  return m ? m[1].toLowerCase() : "";
}

/**
 * Dateiname mit erhaltener Endung: Stamm wird gekürzt, nicht die Endung.
 * fileName("Arbeitsschein sehr lang ….PDF", 40) → "Arbeitsschein sehr lang ….pdf"
 */
export function fileName(raw: string, max = 60, forcedExt?: string): string {
  const ext = (forcedExt ?? extOf(raw)).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  let stem = (raw ?? "").trim();
  if (ext && stem.toLowerCase().endsWith(`.${ext}`)) stem = stem.slice(0, stem.length - ext.length - 1);
  const room = Math.max(8, max - (ext ? ext.length + 1 : 0));
  stem = cleanSegment(stem, room, "datei");
  return ext ? `${stem}.${ext}` : stem;
}

/** "2026-11-23 13:38:04" → "20261123" */
export function dayStamp(at: string): string {
  const m = (at ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}${m[2]}${m[3]}` : "00000000";
}

/** Dokument im Ticket: "07_20261123_Betreff-kurz.pdf" (max ~50 Zeichen). */
export function docFileName(n: number, at: string, betreff: string, ext: string): string {
  return fileName(`${String(n).padStart(2, "0")}_${dayStamp(at)}_${betreff || "dokument"}`, 50, ext || "bin");
}

/** Mail-Anhang: "07-2_Originalname.pdf" (max ~50 Zeichen, Endung aus dem Originalnamen). */
export function mailAttachmentFileName(n: number, k: number, original: string, fallbackExt = "bin"): string {
  const ext = extOf(original) || fallbackExt;
  const stem = original.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  return fileName(`${String(n).padStart(2, "0")}-${k}_${stem || "anhang"}`, 50, ext);
}

/** SharePoint erlaubt 400 Zeichen für den dekodierten Pfad; Windows lokal 260 ohne Long-Path. */
export const SHAREPOINT_MAX_PATH = 400;

export function checkRemotePath(path: string, prefixLen = 0): { ok: boolean; length: number } {
  const length = prefixLen + path.length;
  return { ok: length <= SHAREPOINT_MAX_PATH, length };
}

/** Kleine Bilder aus Mail-Signaturen (Logos, Social-Icons) erkennen. */
const IMG = new Set(["png", "jpg", "jpeg", "gif", "bmp", "emz", "wmz", "wmf"]);
export function isSignatureImage(name: string, bytes: number, opts: { maxBytes?: number; inlineMaxBytes?: number } = {}): boolean {
  const ext = extOf(name);
  if (!IMG.has(ext)) return false;
  const maxBytes = opts.maxBytes ?? 15_000;
  const inlineMax = opts.inlineMaxBytes ?? 50_000;
  if (bytes <= maxBytes) return true;
  return /^(image|bild|grafik|logo|signatur|outlook-)\w{0,12}\d*\.\w+$/i.test(name.trim()) && bytes <= inlineMax;
}
