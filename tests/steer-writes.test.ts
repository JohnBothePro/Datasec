import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWithAuth } from "../src/auth.ts";
import { session } from "../src/client.ts";
import { createDatasecServer } from "../src/tools.ts";
import { attachDocumentGuided, forwardGuided, sendMailGuided } from "../src/helpers/write-guided.ts";

async function withSession<T>(fn: () => Promise<T>): Promise<T> {
  const prev = session.env;
  try {
    return await fn();
  } finally {
    session.setEnv(prev);
  }
}

describe("datasec_h_forward", () => {
  it("previews without confirm and does not call SOAP", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await forwardGuided({
        env: "test",
        ticketnr: "32-1",
        receiver: "jbothe",
        deps: {
          forwardTicket: async () => {
            called++;
            throw new Error("no write");
          },
        },
      });
      assert.equal(env.ok, true);
      const data = env.data as { mode: string; planned: { receiver: string } };
      assert.equal(data.mode, "preview");
      assert.equal(data.planned.receiver, "jbothe");
      assert.equal(called, 0);
      assert.equal(session.env, "test");
    });
  });

  it("writes only with confirm:true", async () => {
    await withSession(async () => {
      const seen: Array<{ nr: string; receiver: string }> = [];
      const env = await forwardGuided({
        env: "prod",
        ticketnr: "32-9",
        receiver: "mueller",
        confirm: true,
        deps: {
          forwardTicket: async (nr, receiver) => {
            seen.push({ nr, receiver });
            return { ok: true, httpStatus: 200, rawXml: "", json: { SUCCESS: true }, returnText: null, success: true };
          },
        },
      });
      assert.equal(env.ok, true);
      assert.equal((env.data as { mode: string }).mode, "executed");
      assert.deepEqual(seen, [{ nr: "32-9", receiver: "mueller" }]);
    });
  });

  it("rejects a street as receiver and blocks a read key", async () => {
    await withSession(async () => {
      const street = await forwardGuided({
        env: "test",
        ticketnr: "1",
        receiver: "Hauptstraße 4",
        confirm: true,
        deps: { forwardTicket: async () => { throw new Error("no"); } },
      });
      assert.match(street.error ?? "", /HARD-NO/);

      const blocked = await runWithAuth({ name: "r", role: "read", envs: ["test", "prod"] }, () =>
        forwardGuided({
          env: "test",
          ticketnr: "1",
          receiver: "jbothe",
          confirm: true,
          deps: { forwardTicket: async () => { throw new Error("no"); } },
        })
      );
      assert.equal(blocked.ok, false);
      assert.match(blocked.error ?? "", /Schreibzugriff/);
    });
  });
});

describe("datasec_h_attach_document", () => {
  it("previews without bytes and without upload", async () => {
    await withSession(async () => {
      const secret = "aGVsbG8=";
      const env = await attachDocumentGuided({
        env: "test",
        ticketnr: "32-1",
        filename: "brief.pdf",
        contentBase64: secret,
        deps: {
          getTicketByNr: async () => { throw new Error("no lookup on preview"); },
          archiveRest: async () => { throw new Error("no upload"); },
        },
      });
      assert.equal(env.ok, true);
      const json = JSON.stringify(env);
      assert.equal(json.includes(secret), false);
      assert.match(json, /sha256/);
      assert.equal((env.data as { mode: string }).mode, "preview");
    });
  });

  it("uploads on confirm into TICKETANLAGEN and does not echo bytes", async () => {
    await withSession(async () => {
      let archived: Record<string, unknown> | null = null;
      const env = await attachDocumentGuided({
        env: "test",
        ticketnr: "32-1",
        filename: "brief.pdf",
        contentBase64: "aGVsbG8=",
        confirm: true,
        deps: {
          getTicketByNr: async () => ({ ok: true, ticket: { ticketnr: "32-1", ticketid: "TID-9" } }),
          archiveRest: async (opts) => {
            archived = opts as unknown as Record<string, unknown>;
            return { ok: true, httpStatus: 200, text: "archived" };
          },
        },
      });
      assert.equal(env.ok, true);
      assert.equal((env.data as { mode: string }).mode, "executed");
      assert.ok(archived);
      assert.equal(archived?.documentType, "TICKETANLAGEN");
      const fields = archived?.indexfields as Record<string, string>;
      assert.equal(fields.TICKETID, "TID-9");
      assert.equal(fields.DATEINAME, "brief.pdf");
      assert.equal(JSON.stringify(env).includes("aGVsbG8="), false);
    });
  });

  it("refuses TICKETARCHIV", async () => {
    await withSession(async () => {
      const env = await attachDocumentGuided({
        env: "test",
        ticketid: "1",
        filename: "x.pdf",
        documentType: "TICKETARCHIV",
        contentBase64: "YQ==",
        confirm: true,
      });
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /TICKETARCHIV/);
    });
  });
});

describe("datasec_h_send_mail", () => {
  const mail = {
    env: "test" as const,
    ticketnr: "32-1",
    to: "a@example.test",
    subject: "Stand",
    body: "Hallo Mandant",
  };

  it("previews recipients, subject and text and does not call Datasec", async () => {
    await withSession(async () => {
      let called = 0;
      const preview = await sendMailGuided({
        ...mail,
        cc: "cc@example.test",
        deps: {
          sendTicketMail: async () => {
            called++;
            throw new Error("no send");
          },
        },
      });
      assert.equal(preview.ok, true);
      const data = preview.data as {
        mode: string;
        sent: boolean;
        planned: { to: string[]; cc: string[]; subject: string; body: string };
      };
      assert.equal(data.mode, "preview");
      assert.equal(data.sent, false);
      assert.deepEqual(data.planned.to, ["a@example.test"]);
      assert.deepEqual(data.planned.cc, ["cc@example.test"]);
      assert.equal(data.planned.subject, "Stand");
      assert.equal(data.planned.body, "Hallo Mandant");
      assert.equal(called, 0);
    });
  });

  it("rejects missing fields without sending", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await sendMailGuided({
        env: "test",
        ticketnr: "32-1",
        to: "a@example.test",
        confirm: true,
        deps: {
          sendTicketMail: async () => {
            called++;
            throw new Error("no send");
          },
        },
      });
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /subject|body|Pflicht/);
      assert.equal(called, 0);
    });
  });

  it("sends once on confirm and passes cc, bcc and attachments", async () => {
    await withSession(async () => {
      const seen: Array<Record<string, unknown>> = [];
      const env = await sendMailGuided({
        ...mail,
        env: "prod",
        bcc: "bcc@example.test",
        attachments: [{ collectid: "C1", viewname: "TICKETANLAGEN" }],
        confirm: true,
        deps: {
          sendTicketMail: async (opts) => {
            seen.push(opts as unknown as Record<string, unknown>);
            return {
              ok: true,
              httpStatus: 200,
              rawXml: "",
              json: { SUCCESS: true },
              returnText: null,
              success: true,
            };
          },
        },
      });
      assert.equal(env.ok, true);
      assert.equal((env.data as { sent: boolean }).sent, true);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0].receivers, ["a@example.test"]);
      assert.deepEqual(seen[0].bcc, ["bcc@example.test"]);
      assert.equal(seen[0].subject, "Stand");
      assert.match(String(seen[0].mailtext), /Hallo Mandant/);
      assert.match(String(seen[0].attachment), /TICKETANLAGEN/);
    });
  });

  it("reports a missing SUCCESS as unclear and does not send again", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await sendMailGuided({
        ...mail,
        confirm: true,
        deps: {
          sendTicketMail: async () => {
            called++;
            return {
              ok: true,
              httpStatus: 200,
              rawXml: "",
              json: { INFOTEXT: "angenommen?" },
              returnText: null,
              success: undefined,
            };
          },
        },
      });
      assert.equal(env.ok, false);
      assert.equal((env.data as { mode: string; sent: boolean }).mode, "unclear");
      assert.equal((env.data as { sent: boolean }).sent, false);
      assert.match(env.error ?? "", /Versand unklar, nicht wiederholen/);
      assert.equal(called, 1);
    });
  });

  it("does not send when the write gate blocks", async () => {
    await withSession(async () => {
      let called = 0;
      const env = await runWithAuth({ name: "r", role: "read", envs: ["test", "prod"] }, () =>
        sendMailGuided({
          ...mail,
          confirm: true,
          deps: {
            sendTicketMail: async () => {
              called++;
              throw new Error("no send");
            },
          },
        })
      );
      assert.equal(env.ok, false);
      assert.match(env.error ?? "", /Schreibzugriff/);
      assert.equal(called, 0);
    });
  });
});

describe("steer tools on the MCP server", () => {
  it("requires env on inbox and previews forward and mail without network", async () => {
    const prev = session.env;
    const orig = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      throw new Error("network");
    }) as typeof fetch;
    const server = createDatasecServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "steer-mcp", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      for (const name of [
        "datasec_h_inbox",
        "datasec_h_dossier",
        "datasec_h_craftsman",
        "datasec_h_attachment",
        "datasec_h_forward",
        "datasec_h_attach_document",
        "datasec_h_send_mail",
      ]) {
        assert.ok(listed.tools.some((t) => t.name === name), name);
      }
      const inbox = listed.tools.find((t) => t.name === "datasec_h_inbox");
      const envProp = (inbox?.inputSchema as { required?: string[] }).required;
      assert.ok(envProp?.includes("env"));

      const missing = await client.callTool({ name: "datasec_h_inbox", arguments: { mandants: ["27"] } });
      assert.match(JSON.stringify(missing), /env/);

      const preview = await client.callTool({
        name: "datasec_h_forward",
        arguments: { env: "test", ticketnr: "32-1", receiver: "jbothe" },
      });
      assert.match(JSON.stringify(preview), /preview/);
      assert.equal(fetches, 0);

      const mailTool = listed.tools.find((t) => t.name === "datasec_h_send_mail");
      assert.match(mailTool?.description ?? "", /sendTicketMail/);
      assert.match(mailTool?.description ?? "", /2\.5\.2\.23/);
      const mailRequired = (mailTool?.inputSchema as { required?: string[] }).required ?? [];
      for (const key of ["env", "to", "subject", "body"]) {
        assert.ok(mailRequired.includes(key), key);
      }

      const mail = await client.callTool({
        name: "datasec_h_send_mail",
        arguments: {
          env: "test",
          ticketnr: "32-1",
          to: "a@example.test",
          subject: "Stand",
          body: "Hallo Mandant",
        },
      });
      const mailJson = JSON.stringify(mail);
      assert.match(mailJson, /preview/);
      assert.match(mailJson, /a@example\.test/);
      assert.match(mailJson, /Stand/);
      assert.match(mailJson, /Hallo Mandant/);
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = orig;
      session.setEnv(prev);
      await client.close();
      await server.close();
    }
  });
});
