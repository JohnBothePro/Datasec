import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WATCH_CONFIG, inServiceHours, nextDelayMs, pollOnce, readWatchConfig, readWatchEvents, readWatchState, watchStatus, type WatchDeps } from "../src/ticket-watch.js";

const cfg = { ...DEFAULT_WATCH_CONFIG, enabled: true };
function mk(dir: string, now: { v: string }, tickets: () => Array<Record<string, string>>, hist: () => Array<Record<string, string>>) {
  const calls = { search: 0, hist: 0, from: [] as string[] };
  const deps: Partial<WatchDeps> = {
    dir,
    now: () => new Date(now.v),
    search: async ({ from, start }) => {
      calls.search++;
      calls.from.push(from);
      const all = tickets().filter((t) => t.update_on >= from).sort((a, b) => a.update_on.localeCompare(b.update_on));
      return { ok: true, tickets: all.slice(start - 1, start - 1 + 100), total: all.length };
    },
    stateHist: async () => {
      calls.hist++;
      return { ok: true, json: { SUCCESS: true, DATA: { ROWS: hist(), ROWCOUNT: String(hist().length) } } };
    },
  };
  return { deps, calls };
}
const T = (o: Record<string, string>) => ({ ticketid: "100", ticketnr: "32-1", state: "Offen", postkorb: "KPM M&#xe4;ngel", update_by: "0032a", update_on: "2026-12-06 10:00:00", create_on: "2026-12-06 09:00:00", create_by: "0032a", ...o });

describe("Mitschreiber", () => {
  it("Konfig: Default aus, Intervall-Untergrenze, Dienstzeiten", () => {
    const dir = mkdtempSync(join(tmpdir(), "w-"));
    assert.equal(readWatchConfig(join(dir, "none.json")).enabled, false);
    writeFileSync(join(dir, "watch.json"), JSON.stringify({ enabled: true, intervalMinutes: 1 }));
    const c = readWatchConfig(join(dir, "watch.json"));
    assert.deepEqual([c.enabled, c.intervalMinutes], [true, 5]);
    assert.equal(inServiceHours(c, new Date("2026-12-07T09:00:00Z")), true); // Mo 10:00 Berlin
    assert.equal(inServiceHours(c, new Date("2026-12-06T09:00:00Z")), false); // So
    assert.equal(inServiceHours(c, new Date("2026-12-07T21:30:00Z")), false);
    assert.ok(nextDelayMs(c, new Date("2026-12-07T09:00:00Z"), 0) < 11 * 60_000);
    assert.ok(nextDelayMs(c, new Date("2026-12-06T09:00:00Z"), 0) >= 60 * 60_000);
  });

  it("deaktiviert → nichts passiert; erster Lauf → seen; zweiter → change + Akteur; idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w-"));
    const now = { v: "2026-12-06T10:05:00+01:00" };
    let tickets = [T({})];
    let hist: Array<Record<string, string>> = [];
    const { deps, calls } = mk(dir, now, () => tickets, () => hist);
    const off = await pollOnce({ deps, config: { ...cfg, enabled: false } });
    assert.equal(off.skipped, "disabled");
    assert.equal(calls.search, 0);

    const r1 = await pollOnce({ deps, config: cfg });
    assert.equal(r1.ok, true);
    assert.equal(r1.requests, 2); // 1 Suche + 1 Statushistorie
    let ev = readWatchEvents({ dir }).events;
    assert.deepEqual(ev.map((e) => e.type), ["seen"]);
    assert.equal(ev[0].postkorb, "KPM Mängel");
    assert.equal(readWatchState(dir).cursor, "2026-12-06 10:00:00");

    // Wiederholung ohne Änderung: keine neuen Ereignisse
    now.v = "2026-12-06T10:15:00+01:00";
    const r2 = await pollOnce({ deps, config: cfg });
    assert.equal(r2.newEvents, 0);

    // Postkorb + Status ändern, update_by wechselt
    tickets = [T({ postkorb: "Clearing", state: "In Bearbeitung", update_by: "0032b", update_on: "2026-12-06 10:20:03" })];
    hist = [{ TICKETID: "100       ", ACTION: "Statuswechsel", STATE: "IN_WORK", STATE_TEXT: "In Bearbeitung", STATE_START: "2026-12-06 10:20:01.0", STATE_END: "" }];
    now.v = "2026-12-06T10:25:00+01:00";
    const r3 = await pollOnce({ deps, config: cfg });
    assert.equal(r3.ok, true);
    ev = readWatchEvents({ dir, ticketid: "100" }).events;
    const pk = ev.find((e) => e.type === "change" && e.field === "postkorb")!;
    assert.deepEqual([pk.from, pk.to, pk.update_by], ["KPM Mängel", "Clearing", "0032b"]);
    assert.equal(pk.window?.[1], "2026-12-06 10:20:03");
    assert.ok(ev.some((e) => e.type === "change" && e.field === "state" && e.to === "In Bearbeitung"));
    assert.ok(ev.some((e) => e.type === "change" && e.field === "bearbeiter" && e.to === "0032b"));
    const st = ev.find((e) => e.type === "state")!;
    assert.equal(st.actor, "0032b");
    assert.equal(st.state, "IN_WORK");

    // erneut: keine Dopplung (Überlappung)
    now.v = "2026-12-06T10:35:00+01:00";
    const r4 = await pollOnce({ deps, config: cfg });
    assert.equal(r4.newEvents, 0);
    assert.equal(readWatchEvents({ dir }).events.length, ev.length);
    assert.equal(watchStatus(dir).readOnly, true);
  });

  it("Statuszeile ohne passenden update_on bekommt keinen Akteur; Fehler wird protokolliert und gezählt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w-"));
    const now = { v: "2026-12-06T10:05:00+01:00" };
    const tickets = [T({ update_on: "2026-12-06 10:00:00" })];
    const hist = [{ TICKETID: "100", ACTION: "Statuswechsel", STATE: "IN_WORK", STATE_TEXT: "In Bearbeitung", STATE_START: "2026-12-06 09:30:00", STATE_END: "" }];
    const { deps } = mk(dir, now, () => tickets, () => hist);
    await pollOnce({ deps, config: cfg });
    assert.equal(readWatchEvents({ dir }).events.filter((e) => e.type === "state").length, 0);
    const bad = await pollOnce({ deps: { ...deps, search: async () => ({ ok: false, tickets: [], total: null, error: "HTTP 500" }) }, config: cfg });
    assert.equal(bad.ok, false);
    const s = readWatchState(dir);
    assert.deepEqual([s.failedPolls, s.consecutiveErrors], [1, 1]);
    assert.match(readFileSync(join(dir, "state.json"), "utf8"), /HTTP 500/);
  });
});
