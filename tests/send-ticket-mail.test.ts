import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";

// Dummy token + test env BEFORE the server modules load. No real Datasec is ever called:
// globalThis.fetch is stubbed for every test in this file.
process.env.DATASEC_TOKEN = "dummy-test-token-not-real";
process.env.DATASEC_ENV = "test";
process.env.DATASEC_WRITES_ENABLED = "true";
process.env.DATASEC_REQUIRE_CONFIRM = "true";
delete process.env.DATASEC_TOKEN_FILE;

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createDatasecServer } = await import("../src/tools.ts");
const { parseAddressList, renderMailtext, buildAttachmentParam, validateMailInput } = await import(
  "../src/ticket-mail.ts"
);

type Captured = { url: string; body: string };
let calls: Captured[] = [];
let nextReturn = '{"SUCCESS":true}';
const origFetch = globalThis.fetch;

function soapResponse(ret: string): string {
  const esc = ret.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return (
    `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soapenv:Body><ns1:sendTicketMailResponse><sendTicketMailReturn>${esc}</sendTicketMailReturn>` +
    `</ns1:sendTicketMailResponse></soapenv:Body></soapenv:Envelope>`
  );
}

before(() => {
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = Buffer.isBuffer(init?.body) ? (init!.body as Buffer).toString("utf8") : String(init?.body);
    calls.push({ url: String(url), body });
    return new Response(soapResponse(nextReturn), { status: 200 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = origFetch;
});

async function call(args: Record<string, unknown>) {
  const server = createDatasecServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "send-mail-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = (await client.callTool({ name: "datasec_send_ticket_mail", arguments: args })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    return { isError: !!r.isError, data: JSON.parse(r.content[0].text) };
  } finally {
    await client.close();
    await server.close();
  }
}

const base = {
  ticketnr: "32-000000-00001",
  to: "j.bothe@grundundgruen.de",
  subject: "Test Betreff",
  body: "Zeile 1\nZeile 2 <b>&</b>",
};

describe("ticket-mail helpers", () => {
  it("parses ; , arrays, names, dedupes, flags invalid", () => {
    const r = parseAddressList(["a@b.de; C@d.de", "Max <c@d.de>, kaputt", "x@y.org"]);
    assert.deepEqual(r.valid, ["a@b.de", "C@d.de", "x@y.org"]);
    assert.deepEqual(r.invalid, ["kaputt"]);
  });
  it("renders plain text as escaped HTML with <br>", () => {
    assert.equal(renderMailtext("a\r\nb <i>"), "a<br>\nb &lt;i&gt;");
    assert.equal(renderMailtext("<p>x</p>", "html"), "<p>x</p>");
  });
  it("builds attachment JSON as documented", () => {
    assert.equal(buildAttachmentParam(undefined), "");
    assert.equal(
      buildAttachmentParam([{ collectid: "1", viewname: "TICKETANLAGEN" }]),
      '[{"collectid":"1","viewname":"TICKETANLAGEN"}]'
    );
  });
  it("validates required fields", () => {
    const v = validateMailInput({ ticketnr: "", to: "nope", subject: " ", body: "" });
    assert.equal(v.errors.length, 5);
  });
});

describe("datasec_send_ticket_mail tool", () => {
  it("without confirm returns a preview and does NOT call Datasec", async () => {
    calls = [];
    const r = await call(base);
    assert.equal(r.isError, false);
    assert.equal(r.data.preview, true);
    assert.equal(r.data.sent, false);
    assert.equal(r.data.env, "test");
    assert.deepEqual(r.data.to, ["j.bothe@grundundgruen.de"]);
    assert.equal(r.data.writeGate.allowed, true);
    assert.equal(calls.length, 0, "preview must never hit Datasec");
  });

  it("confirm:false is also only a preview", async () => {
    calls = [];
    const r = await call({ ...base, confirm: false });
    assert.equal(r.data.preview, true);
    assert.equal(calls.length, 0);
  });

  it("invalid input is rejected without calling Datasec, even with confirm", async () => {
    calls = [];
    const r = await call({ ...base, to: "kein-at-zeichen", confirm: true });
    assert.equal(r.isError, true);
    assert.equal(r.data.sent, false);
    assert.equal(calls.length, 0);
  });

  it("confirm:true sends SOAP sendTicketMail with documented params", async () => {
    calls = [];
    nextReturn = '{"SUCCESS":true}';
    const r = await call({
      ...base,
      to: ["j.bothe@grundundgruen.de", "j.bothe@grundundgruen.de"],
      cc: "cc1@grundundgruen.de; cc2@grundundgruen.de",
      bcc: ["bcc@grundundgruen.de"],
      confirm: true,
    });
    assert.equal(r.isError, false);
    assert.equal(r.data.sent, true);
    assert.equal(r.data.success, true);
    assert.equal(calls.length, 1);
    const { url, body } = calls[0];
    assert.match(url, /dokuwebintegration-saml-0032\.datasec\.de\/api\/webservices\/Tickets\.cfc$/);
    assert.match(body, /<dw:sendTicketMail>/);
    assert.match(body, /<dw:sTicketnr>32-000000-00001<\/dw:sTicketnr>/);
    assert.match(body, /<dw:lsReceiver>j\.bothe@grundundgruen\.de<\/dw:lsReceiver>/);
    assert.match(body, /<dw:lsReceiverCC>cc1@grundundgruen\.de;cc2@grundundgruen\.de<\/dw:lsReceiverCC>/);
    assert.match(body, /<dw:lsReceiverBCC>bcc@grundundgruen\.de<\/dw:lsReceiverBCC>/);
    assert.match(body, /<dw:sSubject>Test Betreff<\/dw:sSubject>/);
    // HTML-escaped once for HTML, then XML-escaped once for SOAP
    assert.match(body, /<dw:sMailtext>Zeile 1&lt;br&gt;\nZeile 2 &amp;lt;b&amp;gt;&amp;amp;&amp;lt;\/b&amp;gt;<\/dw:sMailtext>/);
    assert.match(body, /<dw:sAttachment><\/dw:sAttachment>/);
    assert.doesNotMatch(JSON.stringify(r.data), /dummy-test-token-not-real/, "token never returned");
  });

  it("reports Datasec ERRORTEXT honestly as not sent", async () => {
    calls = [];
    nextReturn = '{"SUCCESS":false,"ERRORTEXT":"Ticket (Ticketnr) existiert nicht."}';
    const r = await call({ ...base, confirm: true });
    assert.equal(r.isError, true);
    assert.equal(r.data.sent, false);
    assert.equal(r.data.errorText, "Ticket (Ticketnr) existiert nicht.");
    assert.equal(calls.length, 1);
  });

  it("non-JSON return is flagged as unclear, not as sent", async () => {
    calls = [];
    nextReturn = "irgendwas";
    const r = await call({ ...base, confirm: true });
    assert.equal(r.data.sent, false);
    assert.match(r.data.warning, /Versand unklar/);
  });
});
