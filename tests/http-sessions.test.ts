import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  SessionRegistry,
  readSessionLimits,
  DEFAULT_SESSION_IDLE_TTL_MS,
  DEFAULT_MAX_SESSIONS,
} from "../src/http-sessions.ts";

function fakeCloser() {
  let closed = 0;
  return {
    closedCount: () => closed,
    close: async () => {
      closed += 1;
    },
  };
}

describe("readSessionLimits", () => {
  it("uses 30 min idle TTL and a finite max-session default", () => {
    const limits = readSessionLimits({});
    assert.equal(limits.idleTtlMs, DEFAULT_SESSION_IDLE_TTL_MS);
    assert.equal(DEFAULT_SESSION_IDLE_TTL_MS, 30 * 60_000);
    assert.equal(limits.maxSessions, DEFAULT_MAX_SESSIONS);
    assert.ok(limits.maxSessions >= 16);
    assert.ok(limits.sweepIntervalMs > 0);
  });

  it("reads TTL and max sessions from env vars", () => {
    const limits = readSessionLimits({
      MCP_SESSION_IDLE_TTL_MS: "120000",
      MCP_MAX_SESSIONS: "8",
      MCP_SESSION_SWEEP_INTERVAL_MS: "5000",
    });
    assert.equal(limits.idleTtlMs, 120_000);
    assert.equal(limits.maxSessions, 8);
    assert.equal(limits.sweepIntervalMs, 5_000);
  });
});

describe("SessionRegistry idle TTL and cap", () => {
  it("updates lastActivity on touch and keeps active sessions", async () => {
    let now = 1_000_000;
    const registry = new SessionRegistry({
      idleTtlMs: 1_000,
      maxSessions: 10,
      now: () => now,
    });
    const transport = fakeCloser();
    const server = fakeCloser();
    await registry.add("s1", transport, server);
    now += 800;
    registry.touch("s1");
    now += 800;
    const expired = await registry.sweep();
    assert.deepEqual(expired, []);
    assert.equal(registry.size, 1);
    assert.equal(transport.closedCount(), 0);
    await registry.closeAll();
  });

  it("closes and drops sessions idle longer than the TTL", async () => {
    let now = 1_000_000;
    const registry = new SessionRegistry({
      idleTtlMs: 1_000,
      maxSessions: 10,
      now: () => now,
    });
    const idleTransport = fakeCloser();
    const idleServer = fakeCloser();
    const liveTransport = fakeCloser();
    const liveServer = fakeCloser();
    await registry.add("idle", idleTransport, idleServer);
    await registry.add("live", liveTransport, liveServer);
    now += 500;
    registry.touch("live");
    now += 600;
    const expired = await registry.sweep();
    assert.deepEqual(expired, ["idle"]);
    assert.equal(registry.get("idle"), undefined);
    assert.ok(registry.get("live"));
    assert.equal(idleTransport.closedCount(), 1);
    assert.equal(idleServer.closedCount(), 1);
    assert.equal(liveTransport.closedCount(), 0);
    assert.equal(liveServer.closedCount(), 0);
    await registry.closeAll();
  });

  it("evicts the oldest idle session when the max-session cap is exceeded", async () => {
    let now = 1_000_000;
    const registry = new SessionRegistry({
      idleTtlMs: 10_000,
      maxSessions: 2,
      now: () => now,
    });
    const aT = fakeCloser();
    const aS = fakeCloser();
    const bT = fakeCloser();
    const bS = fakeCloser();
    const cT = fakeCloser();
    const cS = fakeCloser();
    await registry.add("a", aT, aS);
    now += 10;
    await registry.add("b", bT, bS);
    now += 10;
    registry.touch("b");
    now += 10;
    await registry.add("c", cT, cS);
    assert.equal(registry.size, 2);
    assert.equal(registry.get("a"), undefined);
    assert.ok(registry.get("b"));
    assert.ok(registry.get("c"));
    assert.equal(aT.closedCount(), 1);
    assert.equal(aS.closedCount(), 1);
    assert.equal(bT.closedCount(), 0);
    await registry.closeAll();
  });

  it("closeAll disposes remaining transports and servers", async () => {
    const registry = new SessionRegistry({
      idleTtlMs: 10_000,
      maxSessions: 10,
    });
    const transport = fakeCloser();
    const server = fakeCloser();
    await registry.add("s1", transport, server);
    await registry.closeAll();
    assert.equal(registry.size, 0);
    assert.equal(transport.closedCount(), 1);
    assert.equal(server.closedCount(), 1);
  });

  it("starts an unref'd sweeper that does not keep the process alive", async () => {
    const registry = new SessionRegistry({
      idleTtlMs: 10_000,
      maxSessions: 10,
    });
    const timer = registry.startSweeper(60_000);
    assert.equal(typeof timer.unref, "function");
    assert.equal(timer.hasRef(), false);
    registry.stopSweeper();
    await registry.closeAll();
  });
});
