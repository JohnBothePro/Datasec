/**
 * HTML for GET/POST /connect — a tiny self-service page in proHAUSplus corporate design.
 * No external scripts; fonts from Google Fonts only.
 */

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
  :root { --green:#91B127; --green-dark:#7a961f; --ink:#1f2a1a; --muted:#6b7563; --bg:#f4f6f0; --card:#ffffff; --line:#dfe5d4; --err:#b4231f; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font-family:'Open Sans', Arial, sans-serif; }
  main { max-width:520px; margin:48px auto; padding:0 16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:28px; box-shadow:0 6px 24px rgba(31,42,26,.06); }
  h1 { font-family:'Montserrat', Arial, sans-serif; font-weight:700; font-size:22px; margin:0 0 6px; }
  h1 span { color:var(--green); }
  p { line-height:1.5; margin:8px 0; }
  .muted { color:var(--muted); font-size:14px; }
  label { display:block; font-family:'Montserrat', Arial, sans-serif; font-weight:600; font-size:13px; margin:18px 0 6px; }
  input, select { width:100%; padding:11px 12px; border:1px solid var(--line); border-radius:8px; font:inherit; font-size:15px; background:#fff; }
  input:focus, select:focus { outline:2px solid var(--green); border-color:var(--green); }
  button { margin-top:22px; width:100%; padding:13px; border:0; border-radius:8px; background:var(--green); color:#fff; font-family:'Montserrat', Arial, sans-serif; font-weight:700; font-size:15px; cursor:pointer; }
  button:hover { background:var(--green-dark); }
  .ok { border-left:5px solid var(--green); }
  .fail { border-left:5px solid var(--err); }
  .fail h1 { color:var(--err); }
  ol { padding-left:20px; } li { margin:4px 0; }
  a { color:var(--green-dark); }
`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@600;700&family=Open+Sans:wght@400;600&display=swap" rel="stylesheet">
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function connectPageHtml(): string {
  return shell(
    "Datasec-Konto verbinden",
    `<div class="card">
  <h1>Datasec-Konto <span>verbinden</span></h1>
  <p class="muted">Einmalig nötig, damit Claude in DOKU@WEB mit <strong>deinen</strong> Postkorb- und Mandantenrechten arbeitet.
  Dein Passwort wird nur für den Abruf des Zugriffstokens benutzt und nicht gespeichert.</p>
  <form method="post" action="/connect" autocomplete="off">
    <label for="apiKey">Dein Datasec-Connector-Key (aus Claude)</label>
    <input id="apiKey" name="apiKey" type="password" required autocomplete="off">
    <label for="login">DOKU@WEB-Benutzername</label>
    <input id="login" name="login" type="text" required autocomplete="username">
    <label for="password">DOKU@WEB-Passwort</label>
    <input id="password" name="password" type="password" required autocomplete="current-password">
    <label for="env">Umgebung</label>
    <select id="env" name="env">
      <option value="all" selected>Produktiv + Test</option>
      <option value="prod">Nur Produktiv</option>
      <option value="test">Nur Test</option>
    </select>
    <button type="submit">Verbinden</button>
  </form>
  <p class="muted" style="margin-top:18px">Nach einem Passwortwechsel in DOKU@WEB bitte hier erneut verbinden.</p>
</div>`
  );
}

export function connectResultHtml(ok: boolean, message: string): string {
  return shell(
    ok ? "Verbunden" : "Verbindung fehlgeschlagen",
    `<div class="card ${ok ? "ok" : "fail"}">
  <h1>${ok ? "Erfolgreich <span>verbunden</span>" : "Nicht verbunden"}</h1>
  <p>${esc(message)}</p>
  ${ok ? "" : `<p class="muted">Tipps:</p><ol class="muted">
    <li>Connector-Key genau so eingeben, wie er in Claude hinterlegt ist.</li>
    <li>DOKU@WEB-Login und Passwort wie in der Web-Oberfläche.</li>
    <li>Der MCP-Server muss Datasec erreichen (Firmennetz/VPN).</li></ol>
  <p><a href="/connect">Zurück zum Formular</a></p>`}
</div>`
  );
}
