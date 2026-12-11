import { test } from "node:test";
import assert from "node:assert/strict";
import { compactTickets, enrichTicketsWithDetail, type TicketSummary } from "../src/rest.js";

test("enrichTicketsWithDetail merges partnerid and keeps order", async () => {
  const tickets: TicketSummary[] = [
    { ticketid: "1", ticketnr: "A", description: "x" },
    { ticketid: "2", ticketnr: "B" },
    { ticketnr: "C" },
  ];
  const fake = async (id: string) =>
    id === "1"
      ? { ok: true, httpStatus: 200, ticket: { partnerid: "1305.1.1.1.1", process: "P" } }
      : { ok: false, httpStatus: 500, ticket: null, error: "HTTP 500" };
  await enrichTicketsWithDetail(tickets, 3, fake as any);
  assert.equal(tickets[0].partnerid, "1305.1.1.1.1");
  assert.equal(tickets[0].process, "P");
  assert.equal(tickets[1]._detailError, "HTTP 500");
  assert.equal(tickets[2]._detailError, "no ticketid");
  assert.deepEqual(tickets.map((t) => t.ticketnr), ["A", "B", "C"]);
});

test("compactTickets drops description", () => {
  const out = compactTickets([{ ticketid: "1", description: "Tel 0123", partnerid: "x" }]);
  assert.deepEqual(out, [{ ticketid: "1", partnerid: "x" }]);
});
