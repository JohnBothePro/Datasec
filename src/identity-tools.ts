/**
 * Per-user Datasec identity tools.
 *
 * Every API key (keys.json) can carry its own DOKU@WEB authToken. Then every
 * Datasec call of that key runs as that user and DOKU@WEB enforces its own
 * Postkorb/Mandanten rights. These tools let a user connect their account and
 * let admins review/revoke identities — secrets are never returned.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fetchDatasecToken, session, type DatasecEnvName } from "./client.js";
import {
  clearUserToken,
  datasecIdentity,
  getAuth,
  isAdmin,
  listKeyIdentities,
  requireUserToken,
  setUserToken,
  type KeyEnv,
} from "./auth.js";
import { ann } from "./tool-annotations.js";

export const IDENTITY_TOOL_NAMES = [
  "datasec_connect_account",
  "datasec_disconnect_account",
  "datasec_admin_identities",
  "datasec_admin_revoke_identity",
] as const;

function textResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    isError,
  };
}

/** Connect a DOKU@WEB account to an API key: fetch token, store it, forget password. */
export async function connectAccount(opts: {
  keyName: string;
  login: string;
  password: string;
  env: KeyEnv | "all";
}): Promise<{ ok: true; keyName: string; login: string; env: string } | { ok: false; error: string }> {
  const probeEnv: DatasecEnvName = opts.env === "all" ? "prod" : opts.env;
  const r = await fetchDatasecToken(probeEnv, opts.login, opts.password);
  if (!r.ok) return { ok: false, error: r.error };
  const w = setUserToken(opts.keyName, r.token, { env: opts.env, login: opts.login.trim() });
  if (!w.ok) return { ok: false, error: w.error };
  console.error(
    `[datasec-mcp] identity connected key=${opts.keyName} login=${opts.login.trim()} env=${opts.env}`
  );
  return { ok: true, keyName: opts.keyName, login: opts.login.trim(), env: opts.env };
}

export function registerIdentityTools(server: McpServer): void {
  server.registerTool(
    "datasec_connect_account",
    {
      annotations: ann.write(),
      description:
        "Verbindet das DOKU@WEB-Konto des aufrufenden API-Keys: holt mit Login+Passwort einmalig das " +
        "persönliche Datasec-Token und speichert es (Passwort wird NICHT gespeichert). Danach laufen alle " +
        "Datasec-Aufrufe dieses Keys mit den Rechten dieses Nutzers (Postkörbe/Mandanten aus DOKU@WEB). " +
        "Bevorzugt: Seite /connect des MCP-Servers nutzen, damit das Passwort nicht im Chat steht. " +
        "Nach Passwortwechsel in DOKU@WEB erneut aufrufen.",
      inputSchema: {
        login: z.string().min(1).describe("DOKU@WEB-Benutzername"),
        password: z.string().min(1).describe("DOKU@WEB-Passwort (wird nur für den Token-Abruf benutzt)"),
        env: z
          .enum(["prod", "test", "all"])
          .optional()
          .describe("Umgebung, für die das Token gilt (Default: all = test+prod)"),
        confirm: z.boolean().optional().describe("Muss true sein"),
      },
    },
    async ({ login, password, env, confirm }) => {
      const auth = getAuth();
      if (!auth) {
        return textResult(
          { ok: false, error: "Nur über HTTP mit API-Key nutzbar (stdio hat keine Key-Identität)." },
          true
        );
      }
      if (auth.fromEnvFallback) {
        return textResult(
          { ok: false, error: "MCP_API_KEY-Fallback hat keinen keys.json-Eintrag; bitte eigenen Key nutzen." },
          true
        );
      }
      if (confirm !== true) {
        return textResult(
          { ok: false, error: "Bestätigung fehlt: bitte mit confirm:true wiederholen." },
          true
        );
      }
      const r = await connectAccount({
        keyName: auth.name,
        login,
        password,
        env: env ?? "all",
      });
      if (!r.ok) return textResult(r, true);
      return textResult({
        ...r,
        message: `DOKU@WEB-Konto '${r.login}' mit Key '${r.keyName}' verbunden. Alle Aufrufe laufen jetzt unter diesem Nutzer.`,
        identity: datasecIdentity(session.env),
      });
    }
  );

  server.registerTool(
    "datasec_disconnect_account",
    {
      annotations: ann.write(),
      description:
        "Entfernt das persönliche Datasec-Token des aufrufenden API-Keys. Danach greift (falls erlaubt) " +
        "wieder das Server-Token, sonst sind Datasec-Aufrufe gesperrt bis zur erneuten Verbindung.",
      inputSchema: { confirm: z.boolean().optional().describe("Muss true sein") },
    },
    async ({ confirm }) => {
      const auth = getAuth();
      if (!auth || auth.fromEnvFallback) {
        return textResult({ ok: false, error: "Kein keys.json-Key im Kontext." }, true);
      }
      if (confirm !== true) {
        return textResult({ ok: false, error: "Bestätigung fehlt: confirm:true." }, true);
      }
      const r = clearUserToken(auth.name);
      if (!r.ok) return textResult(r, true);
      console.error(`[datasec-mcp] identity disconnected key=${auth.name}`);
      return textResult({ ok: true, keyName: auth.name, message: "Persönliches Token entfernt." });
    }
  );

  server.registerTool(
    "datasec_admin_identities",
    {
      annotations: ann.read(),
      description:
        "Admin: Übersicht aller API-Keys und ihrer Datasec-Identität (DOKU@WEB-Login, eigenes Token je Umgebung, " +
        "sharedToken-Freigabe, Postkorb-Sperrliste). Keine Secrets. Zeigt auch, ob DATASEC_REQUIRE_USER_TOKEN aktiv ist.",
      inputSchema: {},
    },
    async () => {
      if (!isAdmin()) {
        return textResult({ ok: false, error: "Nur für Keys mit Rolle admin." }, true);
      }
      const keys = listKeyIdentities();
      const withOwn = keys.filter((k) => k.ownTokenEnvs.length > 0).length;
      return textResult({
        ok: true,
        requireUserToken: requireUserToken(),
        sharedTokenLoaded: session.tokenLoaded,
        summary: {
          keys: keys.length,
          withOwnToken: withOwn,
          withoutOwnToken: keys.length - withOwn,
          sharedTokenAllowed: keys.filter((k) => k.sharedToken).length,
        },
        keys,
      });
    }
  );

  server.registerTool(
    "datasec_admin_revoke_identity",
    {
      annotations: ann.write(),
      description:
        "Admin: entfernt das persönliche Datasec-Token eines API-Keys (z. B. bei Austritt oder Passwortwechsel).",
      inputSchema: {
        keyName: z.string().min(1).describe("name des Eintrags in keys.json"),
        confirm: z.boolean().optional().describe("Muss true sein"),
      },
    },
    async ({ keyName, confirm }) => {
      if (!isAdmin()) {
        return textResult({ ok: false, error: "Nur für Keys mit Rolle admin." }, true);
      }
      if (confirm !== true) {
        return textResult({ ok: false, error: "Bestätigung fehlt: confirm:true." }, true);
      }
      const r = clearUserToken(keyName);
      if (!r.ok) return textResult(r, true);
      console.error(`[datasec-mcp] identity revoked key=${keyName} by=${getAuth()?.name ?? "local"}`);
      return textResult({ ok: true, keyName, message: "Persönliches Token entfernt." });
    }
  );
}
