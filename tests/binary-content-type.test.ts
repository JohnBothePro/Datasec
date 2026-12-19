import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isBinaryContentType } from "../src/archive/download.ts";
import { session } from "../src/client.ts";
import { getDocument } from "../src/documents.ts";
import { createDatasecServer } from "../src/tools.ts";

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

describe("isBinaryContentType", () => {
  it("treats Office Open XML as binary even though the MIME type contains xml", () => {
    assert.equal(isBinaryContentType(DOCX), true);
    assert.equal(isBinaryContentType(`${DOCX}; charset=utf-8`), true);
    assert.equal(isBinaryContentType(XLSX), true);
    assert.equal(isBinaryContentType(PPTX), true);
  });

  it("treats genuine XML, JSON, text, and JavaScript as text", () => {
    assert.equal(isBinaryContentType("application/xml; charset=utf-8"), false);
    assert.equal(isBinaryContentType("text/xml"), false);
    assert.equal(isBinaryContentType("application/json"), false);
    assert.equal(isBinaryContentType("application/problem+json"), false);
    assert.equal(isBinaryContentType("application/json; charset=utf-8"), false);
    assert.equal(isBinaryContentType("text/plain"), false);
    assert.equal(isBinaryContentType("text/html; charset=utf-8"), false);
    assert.equal(isBinaryContentType("application/javascript"), false);
    assert.equal(isBinaryContentType("application/xhtml+xml"), false);
  });

  it("treats PDF, ZIP, images, legacy Office, and octet-stream as binary", () => {
    assert.equal(isBinaryContentType("application/pdf"), true);
    assert.equal(isBinaryContentType("application/octet-stream"), true);
    assert.equal(isBinaryContentType("application/zip"), true);
    assert.equal(isBinaryContentType("application/x-dw-zip"), true);
    assert.equal(isBinaryContentType("image/jpeg"), true);
    assert.equal(isBinaryContentType("image/png"), true);
    assert.equal(isBinaryContentType("application/msword"), true);
    assert.equal(isBinaryContentType("application/vnd.ms-excel"), true);
    assert.equal(isBinaryContentType("application/vnd.ms-powerpoint"), true);
  });

  it("keeps a missing Content-Type as text (Datasec XML/JSON APIs)", () => {
    assert.equal(isBinaryContentType(null), false);
  });
});

describe("getDocument Office Open XML encoding (mocked fetch)", () => {
  const origFetch = globalThis.fetch;
  const origToken = process.env.DATASEC_TOKEN;
  const docxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0xfe]);

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.DATASEC_TOKEN;
    else process.env.DATASEC_TOKEN = origToken;
    session.reloadToken();
  });

  async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const server = createDatasecServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "office-b64-test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      return await fn(client);
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("returns .docx bytes as Base64, not UTF-8 text", async () => {
    process.env.DATASEC_TOKEN = "test-token-not-real";
    session.reloadToken();
    globalThis.fetch = (async () =>
      new Response(docxBytes, {
        status: 200,
        headers: { "content-type": DOCX },
      })) as typeof fetch;

    const fetched = await getDocument({
      documentType: "TICKETANLAGEN",
      indexField: "COLLECTID",
      indexValue: "1",
      format: "binary",
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.isBinary, true);
    assert.equal(fetched.base64, docxBytes.toString("base64"));
    assert.equal(fetched.text, "");

    const result = await withClient((c) =>
      c.callTool({
        name: "datasec_get_document",
        arguments: {
          documentType: "TICKETANLAGEN",
          indexField: "COLLECTID",
          indexValue: "1",
          format: "binary",
        },
      })
    );
    const payload = JSON.parse(String((result.content[0] as { text: string }).text));
    assert.equal(payload.isBinary, true);
    assert.equal(payload.base64, docxBytes.toString("base64"));
  });

  it("returns .xlsx bytes as Base64", async () => {
    process.env.DATASEC_TOKEN = "test-token-not-real";
    session.reloadToken();
    globalThis.fetch = (async () =>
      new Response(docxBytes, {
        status: 200,
        headers: { "content-type": XLSX },
      })) as typeof fetch;

    const fetched = await getDocument({
      documentType: "TICKETANLAGEN",
      indexField: "COLLECTID",
      indexValue: "2",
      format: "binary",
    });
    assert.equal(fetched.isBinary, true);
    assert.equal(fetched.base64, docxBytes.toString("base64"));
  });

  it("still returns application/xml as UTF-8 text", async () => {
    process.env.DATASEC_TOKEN = "test-token-not-real";
    session.reloadToken();
    const xml = "<documents><row id=\"1\"/></documents>";
    globalThis.fetch = (async () =>
      new Response(xml, {
        status: 200,
        headers: { "content-type": "application/xml; charset=utf-8" },
      })) as typeof fetch;

    const fetched = await getDocument({
      documentType: "TICKETANLAGEN",
      indexField: "COLLECTID",
      indexValue: "3",
      format: "text",
    });
    assert.equal(fetched.isBinary, false);
    assert.equal(fetched.base64, undefined);
    assert.equal(fetched.text, xml);
  });
});
