#!/usr/bin/env node
/**
 * Datasec MCP — remote HTTP (Streamable HTTP on /mcp + legacy SSE on /sse).
 * Bind 0.0.0.0, PORT default 8788.
 * Auth: keys.json (MCP_KEYS_FILE) and/or MCP_API_KEY; Bearer or x-api-key.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createDatasecServer } from "./tools.js";
import { session } from "./client.js";
import { SessionRegistry, readSessionLimits } from "./http-sessions.js";
import { helpersEnabled } from "./helpers/envelope.js";
import {
  allowAnon,
  authConfigured,
  authPublic,
  datasecIdentity,
  extractTokenFromHeaders,
  getKeysFilePath,
  loadKeys,
  getSkippedKeyEntries,
  requireUserToken,
  resolveKey,
  runWithAuth,
  type AuthContext,
} from "./auth.js";
import { connectAccount } from "./identity-tools.js";
import { connectPageHtml, connectResultHtml } from "./connect-page.js";
import { startWatcher } from "./ticket-watch.js";
import { startArchiveScheduler } from "./archive/start.js";

const PORT = Number(process.env.PORT ?? 8788);
const HOST = process.env.HOST ?? "0.0.0.0";
const ACCESS_LOG = join(process.cwd(), "mcp-access.log");

type AnyTransport = StreamableHTTPServerTransport | SSEServerTransport;
const sessionLimits = readSessionLimits();
const sessions = new SessionRegistry<AnyTransport, McpServer>(sessionLimits);

/** Optional mcp-session-id → key name (for logging; never stores secret). */
const sessionKeyNames: Record<string, string> = {};

function transportOf(sessionId: string | undefined): AnyTransport | undefined {
  if (!sessionId) return undefined;
  return sessions.get(sessionId)?.transport;
}

declare global {
  namespace Express {
    interface Request {
      datasecAuth?: AuthContext;
    }
  }
}

function accessLog(line: string): void {
  console.error(line);
  try {
    appendFileSync(ACCESS_LOG, line + "\n");
  } catch {
    /* ignore disk errors */
  }
}

function bodyMeta(body: unknown): { bodyType: string; tool: string } {
  if (!body || typeof body !== "object") {
    return { bodyType: typeof body, tool: "-" };
  }
  const b = body as Record<string, unknown>;
  if (Array.isArray(body)) return { bodyType: "array", tool: "-" };
  const bodyType = typeof b.method === "string" ? b.method : typeof body;
  const params = b.params as Record<string, unknown> | undefined;
  const tool =
    params && typeof params.name === "string" ? params.name : "-";
  return { bodyType, tool };
}

function unauthorized(res: Response, message: string): void {
  res.status(401).json({
    jsonrpc: "2.0",
    error: { code: -32001, message },
    id: null,
  });
}

/** Simple per-IP limiter for /connect (brute-force protection). */
const connectAttempts = new Map<string, { n: number; until: number }>();
const CONNECT_MAX = 5;
const CONNECT_WINDOW_MS = 15 * 60_000;

function connectLimited(ip: string): boolean {
  const now = Date.now();
  const e = connectAttempts.get(ip);
  if (!e || e.until < now) {
    connectAttempts.set(ip, { n: 1, until: now + CONNECT_WINDOW_MS });
    return false;
  }
  e.n += 1;
  return e.n > CONNECT_MAX;
}

function clientIp(req: Request): string {
  return String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "");
}

function apiKeyGate(req: Request, res: Response, next: NextFunction): void {
  // /health handled separately (partial info without key); /connect carries the key in the form
  if (req.path === "/health" || req.path === "/connect") {
    next();
    return;
  }

  const configured = authConfigured();
  if (!configured) {
    if (allowAnon()) {
      next();
      return;
    }
    console.error(
      "[datasec-mcp] auth denied: no keys.json and no MCP_API_KEY (set MCP_ALLOW_ANON=true to allow)"
    );
    unauthorized(
      res,
      "Unauthorized: API-Key erforderlich (keys.json / MCP_KEYS_FILE oder MCP_API_KEY)"
    );
    return;
  }

  const token = extractTokenFromHeaders({
    authorization: req.headers.authorization,
    "x-api-key": req.headers["x-api-key"] as string | undefined,
  });
  const ctx = resolveKey(token);
  if (!ctx) {
    accessLog(
      `[datasec-mcp] diag auth FAIL path=${req.path} method=${req.method} ` +
        `hasToken=${Boolean(token)} tokenLen=${token ? String(token).length : 0}`
    );
    unauthorized(
      res,
      "Unauthorized: gültiger API-Key erforderlich (Bearer oder x-api-key)"
    );
    return;
  }

  req.datasecAuth = ctx;
  const { bodyType, tool } = bodyMeta(req.body);
  accessLog(
    `[datasec-mcp] diag auth OK path=${req.path} method=${req.method} ` +
      `key=${ctx.name}/${ctx.role} sid=${String(req.headers["mcp-session-id"] ?? "")} ` +
      `bodyType=${bodyType} tool=${tool}`
  );
  next();
}

function withRequestAuth(
  req: Request,
  res: Response,
  handler: () => Promise<void>
): void {
  const ctx = req.datasecAuth;
  const { bodyType, tool } = bodyMeta(req.body);
  const t0 = Date.now();
  void (async () => {
    try {
      await runWithAuth(ctx, () => handler());
    } catch (error) {
      console.error(
        "[datasec-mcp] handler error:",
        error instanceof Error ? error.message : error
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    } finally {
      if (bodyType === "tools/call" || tool !== "-") {
        const durationMs = Date.now() - t0;
        const id = datasecIdentity(session.env, ctx);
        accessLog(
          `[datasec-mcp] diag timing path=${req.path} bodyType=${bodyType} ` +
            `tool=${tool} durationMs=${durationMs} key=${ctx?.name ?? "-"} ` +
            `dsUser=${id.source}${id.login ? `:${id.login}` : ""} env=${session.env}`
        );
      }
    }
  })();
}

async function main(): Promise<void> {
  session.reloadToken();
  loadKeys();

  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use("/connect", express.urlencoded({ extended: false, limit: "16kb" }));

  // diag: log who hits /mcp (no secrets)
  app.use((req, _res, next) => {
    if (req.path === "/mcp" || req.path === "/sse" || req.path === "/messages") {
      const ua = String(req.headers["user-agent"] ?? "");
      const accept = String(req.headers["accept"] ?? "");
      const ip = String(
        req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? ""
      );
      const country = String(req.headers["cf-ipcountry"] ?? "");
      const ray = String(req.headers["cf-ray"] ?? "");
      const hasAuth = Boolean(req.headers.authorization);
      const hasKey = Boolean(req.headers["x-api-key"]);
      accessLog(
        `[datasec-mcp] diag access method=${req.method} path=${req.path} ` +
          `ip=${ip} country=${country} ray=${ray} hasAuth=${hasAuth} hasKey=${hasKey} ` +
          `accept=${JSON.stringify(accept)} ua=${JSON.stringify(ua.slice(0, 160))}`
      );
    }
    next();
  });

  app.use(apiKeyGate);

  app.get("/health", (req, res) => {
    const token = extractTokenFromHeaders({
      authorization: req.headers.authorization,
      "x-api-key": req.headers["x-api-key"] as string | undefined,
    });
    const ctx = resolveKey(token);
    const body: Record<string, unknown> = {
      ok: true,
      service: "datasec-mcp",
      env: session.env,
      tokenLoaded: session.tokenLoaded,
      writesEnabled: session.writesEnabled,
      helpersEnabled: helpersEnabled(),
      httpSessions: sessions.size,
      sessionIdleTtlMs: sessionLimits.idleTtlMs,
      maxSessions: sessionLimits.maxSessions,
      authRequired: authConfigured() || !allowAnon(),
      keysFile: getKeysFilePath(),
      keyCount: loadKeys().length,
      skippedKeyEntries: getSkippedKeyEntries(),
      requireUserToken: requireUserToken(),
      userTokenKeys: loadKeys().filter((k) => k.datasecToken || k.datasecTokens || k.datasecTokenFile).length,
    };
    if (ctx) {
      body.auth = authPublic(ctx);
      body.datasecIdentity = datasecIdentity(session.env, ctx);
    }
    res.json(body);
  });

  // ── /connect: Mitarbeiter verbindet sein DOKU@WEB-Konto mit seinem API-Key ──
  app.get("/connect", (_req, res) => {
    res.type("html").send(connectPageHtml());
  });

  app.post("/connect", (req, res) => {
    void (async () => {
      const ip = clientIp(req);
      if (connectLimited(ip)) {
        accessLog(`[datasec-mcp] connect RATE-LIMIT ip=${ip}`);
        res.status(429).type("html").send(
          connectResultHtml(false, "Zu viele Versuche. Bitte in 15 Minuten erneut probieren.")
        );
        return;
      }
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      const apiKey = String(b.apiKey ?? "").trim();
      const login = String(b.login ?? "").trim();
      const password = String(b.password ?? "");
      const envRaw = String(b.env ?? "all").trim().toLowerCase();
      const env = envRaw === "prod" || envRaw === "test" ? envRaw : "all";
      const ctx = resolveKey(apiKey);
      if (!ctx || ctx.fromEnvFallback) {
        accessLog(`[datasec-mcp] connect FAIL ip=${ip} reason=unknown_key`);
        res.status(401).type("html").send(
          connectResultHtml(false, "API-Key unbekannt. Bitte den persönlichen Datasec-Connector-Key verwenden.")
        );
        return;
      }
      if (!login || !password) {
        res.status(400).type("html").send(connectResultHtml(false, "Login und Passwort sind Pflichtfelder."));
        return;
      }
      const r = await connectAccount({ keyName: ctx.name, login, password, env });
      if (!r.ok) {
        accessLog(`[datasec-mcp] connect FAIL ip=${ip} key=${ctx.name} login=${login} reason=${r.error}`);
        res.status(400).type("html").send(connectResultHtml(false, r.error));
        return;
      }
      accessLog(`[datasec-mcp] connect OK ip=${ip} key=${ctx.name} login=${login} env=${env}`);
      res.type("html").send(
        connectResultHtml(
          true,
          `DOKU@WEB-Konto „${login}“ ist jetzt mit dem Key „${ctx.name}“ verbunden (${env === "all" ? "test + prod" : env}). ` +
            "Du kannst das Fenster schließen – in Claude ist nichts weiter zu tun."
        )
      );
    })().catch((e) => {
      console.error("[datasec-mcp] connect error:", e instanceof Error ? e.message : e);
      if (!res.headersSent) res.status(500).type("html").send(connectResultHtml(false, "Interner Fehler."));
    });
  });

  // Streamable HTTP (modern)
  app.all("/mcp", (req, res) => {
    withRequestAuth(req, res, async () => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      let transport: StreamableHTTPServerTransport;

      if (sessionId && sessions.get(sessionId)) {
        const existing = transportOf(sessionId);
        if (!(existing instanceof StreamableHTTPServerTransport)) {
          res.status(400).json({
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message:
                "Bad Request: Session exists but uses a different transport protocol",
            },
            id: null,
          });
          return;
        }
        sessions.touch(sessionId);
        transport = existing;
        if (req.datasecAuth && sessionId) {
          sessionKeyNames[sessionId] = req.datasecAuth.name;
        }
      } else if (
        sessionId &&
        !sessions.get(sessionId) &&
        !(req.method === "POST" && isInitializeRequest(req.body))
      ) {
        const { bodyType, tool } = bodyMeta(req.body);
        accessLog(
          `[datasec-mcp] diag STALE session sid=${sessionId} method=${req.method} ` +
            `bodyType=${bodyType} tool=${tool}`
        );
        res.status(404).json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message:
              "Session not found: MCP was restarted or session expired. Start a new Claude chat / reconnect the connector.",
          },
          id:
            req.body && typeof req.body === "object" && "id" in req.body
              ? (req.body as { id: unknown }).id
              : null,
        });
        return;
      } else if (
        (!sessionId || !sessions.get(sessionId)) &&
        req.method === "POST" &&
        isInitializeRequest(req.body)
      ) {
        await sessions.prepareForNewSession();
        const server = createDatasecServer();
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.register(sid, transport, server);
            if (req.datasecAuth) {
              sessionKeyNames[sid] = req.datasecAuth.name;
              console.error(
                `[datasec-mcp] session ${sid} auth=${req.datasecAuth.name}/${req.datasecAuth.role}`
              );
            }
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) void sessions.remove(sid);
          if (sid && sessionKeyNames[sid]) delete sessionKeyNames[sid];
        };
        await server.connect(transport);
      } else {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: "Bad Request: No valid session ID provided",
          },
          id: null,
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    });
  });

  // Legacy SSE (older clients / mcp-remote)
  app.get("/sse", (req, res) => {
    withRequestAuth(req, res, async () => {
      const transport = new SSEServerTransport("/messages", res);
      const server = createDatasecServer();
      await sessions.add(transport.sessionId, transport, server);
      if (req.datasecAuth) {
        sessionKeyNames[transport.sessionId] = req.datasecAuth.name;
        console.error(
          `[datasec-mcp] sse session ${transport.sessionId} auth=${req.datasecAuth.name}/${req.datasecAuth.role}`
        );
      }
      res.on("close", () => {
        void sessions.remove(transport.sessionId);
        delete sessionKeyNames[transport.sessionId];
      });
      await server.connect(transport);
    });
  });

  app.post("/messages", (req, res) => {
    withRequestAuth(req, res, async () => {
      const sessionId = req.query.sessionId as string;
      const existing = transportOf(sessionId);
      if (!(existing instanceof SSEServerTransport)) {
        res.status(400).json({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "Bad Request: Session exists but uses a different transport protocol",
          },
          id: null,
        });
        return;
      }
      if (req.datasecAuth && sessionId) {
        sessionKeyNames[sessionId] = req.datasecAuth.name;
      }
      sessions.touch(sessionId);
      await existing.handlePostMessage(req, res, req.body);
    });
  });

  const httpServer = app.listen(PORT, HOST, () => {
    sessions.startSweeper(sessionLimits.sweepIntervalMs);
    try {
      startWatcher();
    } catch (e) {
      console.error(`[datasec-watch] Start fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      startArchiveScheduler();
    } catch (e) {
      console.error(`[archiv] Start fehlgeschlagen: ${e instanceof Error ? e.message : String(e)}`);
    }
    const keysPath = getKeysFilePath();
    const n = loadKeys().length;
    const mode = authConfigured()
      ? `keys=${n}${keysPath ? ` @ ${keysPath}` : ""}${
          process.env.MCP_API_KEY?.trim() ? "+MCP_API_KEY" : ""
        }`
      : allowAnon()
        ? "anon"
        : "deny-all";
    console.error(
      `[datasec-mcp] HTTP listening http://${HOST}:${PORT}/mcp ` +
        `(SSE /sse, connect /connect) env=${session.env} tokenLoaded=${session.tokenLoaded} ` +
        `writes=${session.writesEnabled} helpers=${helpersEnabled()} auth=${mode} ` +
        `requireUserToken=${requireUserToken()} ` +
        `sessionIdleTtlMs=${sessionLimits.idleTtlMs} maxSessions=${sessionLimits.maxSessions}`
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[datasec-mcp] ${signal} received, closing HTTP sessions`);
    sessions.stopSweeper();
    void sessions.closeAll().finally(() => {
      httpServer.close(() => process.exit(0));
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[datasec-mcp] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
