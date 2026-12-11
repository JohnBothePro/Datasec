/**
 * Pure helpers for datasec_send_ticket_mail (SOAP sendTicketMail, API-Doku §2.5.2.23).
 * Kept separate from tools.ts so they are unit-testable without a live Datasec.
 */

const EMAIL_RE = /^[^\s@;,<>"]+@[^\s@;,<>"]+\.[^\s@;,<>"]+$/;

export interface ParsedAddresses {
  valid: string[];
  invalid: string[];
}

/** Accepts a string ("a@b.de; c@d.de" or "a@b.de, c@d.de") or an array of such strings. */
export function parseAddressList(input: string | string[] | undefined | null): ParsedAddresses {
  if (input === undefined || input === null) return { valid: [], invalid: [] };
  const parts = (Array.isArray(input) ? input : [input])
    .flatMap((s) => String(s).split(/[;,\n]/))
    .map((s) => s.trim())
    .map((s) => {
      // "Name <a@b.de>" → a@b.de
      const m = s.match(/<([^<>]+)>\s*$/);
      return (m ? m[1] : s).trim();
    })
    .filter((s) => s.length > 0);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const p of parts) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (EMAIL_RE.test(p) ? valid : invalid).push(p);
  }
  return { valid, invalid };
}

function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * sMailtext darf HTML enthalten. Plain-Text wird HTML-escaped und Zeilenumbrüche
 * werden zu <br>, damit Absätze im Mailclient erhalten bleiben.
 */
export function renderMailtext(body: string, format: "text" | "html" = "text"): string {
  if (format === "html") return body;
  return htmlEscape(body.replace(/\r\n?/g, "\n")).replace(/\n/g, "<br>\n");
}

export interface AttachmentRef {
  collectid: string;
  viewname: string;
}

/** sAttachment-Format laut Doku: [{"collectid":"…","viewname":"…"}] */
export function buildAttachmentParam(att: AttachmentRef[] | undefined): string {
  if (!att || att.length === 0) return "";
  return JSON.stringify(att.map((a) => ({ collectid: a.collectid, viewname: a.viewname })));
}

export interface MailValidation {
  to: string[];
  cc: string[];
  bcc: string[];
  errors: string[];
}

export function validateMailInput(input: {
  ticketnr: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  body: string;
}): MailValidation {
  const to = parseAddressList(input.to);
  const cc = parseAddressList(input.cc);
  const bcc = parseAddressList(input.bcc);
  const errors: string[] = [];
  if (!input.ticketnr || !input.ticketnr.trim()) errors.push("ticketnr fehlt.");
  if (to.valid.length === 0) errors.push("Mindestens ein Empfänger (to) ist Pflicht.");
  const bad = [...to.invalid, ...cc.invalid, ...bcc.invalid];
  if (bad.length) errors.push(`Ungültige E-Mail-Adresse(n): ${bad.join(", ")}`);
  if (!input.subject || !input.subject.trim()) errors.push("subject (Betreff) ist Pflicht.");
  if (!input.body || !input.body.trim()) errors.push("body (Mailtext) ist Pflicht.");
  return { to: to.valid, cc: cc.valid, bcc: bcc.valid, errors };
}
