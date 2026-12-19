/**
 * Classify Datasec HTTP Content-Type values as binary vs text.
 *
 * A naive /xml|json|text|javascript/ substring check treats Office Open XML
 * (`…openxmlformats-officedocument…`) as text because the word "xml" appears
 * inside "openxmlformats". Match the media type instead.
 */

const BINARY_EXACT = new Set([
  "application/pdf",
  "application/x-pdf",
  "application/octet-stream",
  "application/zip",
  "application/x-zip",
  "application/x-zip-compressed",
  "application/x-dw-zip",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.ms-office",
]);

const TEXT_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/xhtml+xml",
  "image/svg+xml",
]);

/** Media type without parameters, lowercased. Empty if missing. */
export function mediaTypeOf(contentType: string | null | undefined): string {
  if (!contentType) return "";
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * True when the payload should be kept as bytes / Base64.
 * Missing Content-Type stays text so Datasec XML/JSON list APIs keep working.
 */
export function isBinaryContentType(contentType: string | null): boolean {
  const media = mediaTypeOf(contentType);
  if (!media) return false;

  if (media.startsWith("application/vnd.openxmlformats-officedocument.")) {
    return true;
  }
  if (BINARY_EXACT.has(media)) return true;
  if (
    (media.startsWith("image/") && media !== "image/svg+xml") ||
    media.startsWith("audio/") ||
    media.startsWith("video/") ||
    media.startsWith("font/")
  ) {
    return true;
  }

  if (media.startsWith("text/")) return false;
  if (TEXT_EXACT.has(media)) return false;
  if (media.endsWith("+json") || media.endsWith("+xml")) return false;
  if (media.includes("html")) return false;

  // Unknown types with a Content-Type were treated as binary before.
  return true;
}
