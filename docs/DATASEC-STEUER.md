# DataSec-Steuer — ein Connector für den Stundenjob

Der Bot **DataSec-Steuer** arbeitet über diesen MCP-Server (Connector `https://datasec-mcp.johns-jarvis.com/mcp`). Freitext-Helfer (`datasec_h_ask`, `h_find_tickets` mit Deckel 10, `h_ticket_briefing` LIGHT) bleiben unverändert. Die neuen Tools sind der operative Pfad: Mandantenpräfix, kompaktes Envelope (`shape: "steer"`), `env` explizit.

Eigenbestand, Default-Mandanten: **600, 605, 27, 900**. PartnerID-Präfix z. B. `27.*`. Straße ist nie ein KEYWORD. MIETERAKTE hat kein PARTNERID; Adressen stehen nicht in den Akten. Die Ticketsuche filtert das Ticketfeld PARTNERID, nicht die Akte.

## Fähigkeit → Tool

| Fähigkeit | Tool | Hinweis |
|-----------|------|---------|
| 1. Alle Tickets der Mandanten, stündlich, mit Delta | `datasec_h_inbox` | `mandants`, `since`, `delta` (`created` / `updated` / `activity`), `nextCursor` bis `paging.complete` |
| 1. Status / Bearbeitungsstand | `datasec_h_inbox` (`state`, `bucket`) und `datasec_h_dossier` | Letzter Bearbeiter: `createdBy` / `updatedBy` |
| 1. Wer hat wann was geändert (Verlauf) | `datasec_h_dossier` (`history`); Liste optional `includeHistory:true` | API-Dump über alle Tickets im Zeitraum, hier clientseitig auf die Ticketnr gefiltert |
| 1. Kategorien offen, Weiterleitung, Handwerkerauftrag, Rückmeldung ausstehend, Anwalt, erledigt | `datasec_h_inbox` Feld `bucket` (+ `flags`) | Priorität siehe Entscheidungen |
| 1. Eingangskanal (Callcenter, Mail, Brief, Anwaltspost) | `datasec_h_inbox` / `h_dossier` Feld `channel` | Nur wenn CHANNEL, EINGANG, TICKETSYSTEM oder TYPE einen bekannten Wert trägt |
| 2. Handwerkerauftrag, Handwerker, Frist, Erledigung, Überfällig, Erinnerung/Eskalation, Rückmeldung | `datasec_h_craftsman` | Frist nie geschätzt |
| 3. PDF lesen (Text) | `datasec_h_attachment` Default `format=text`; Roh-Tool `datasec_get_document` Default `format=text` | TICKETANLAGEN + TICKETID, nie TICKETARCHIV |
| 3. PDF als Datei | `datasec_h_attachment` `format=file` oder `both`; Roh-Tool `format=binary` | Base64 bis ca. 1 MB, danach nur `byteLength` |
| 4. Status ändern | `datasec_h_set_state` | ohne `confirm` nur Vorschau. `env` hier optional (Session), bei den neuen Tools Pflicht |
| 4. Notiz / Kommentar | `datasec_h_add_note` | gleich |
| 4. Weiterleitung / Bearbeiter | `datasec_h_forward` | `receiver` = Login (`sReceiver`), keine Straße |
| 4. Ticket anlegen | `datasec_h_create_ticket` | Straße nie als Keyword |
| 4. Dokument anhängen | `datasec_h_attach_document` | REST `adddocument`, Default TICKETANLAGEN. Vorschau ohne Bytes (sha256 + Länge) |
| 4. Ticketmail | `datasec_h_send_mail`, Roh-Tool `datasec_send_ticket_mail` | SOAP `sendTicketMail` §2.5.2.23. Pflicht to, subject, body. Optional cc, bcc, Anlagen. Ohne confirm nur Vorschau |

Stundenlauf, ein Call pro Runde, dann nur bei `paging.complete === false` den `nextCursor` nachziehen:

```json
{
  "env": "test",
  "mandants": ["600", "605", "27", "900"],
  "since": "2026-12-10 08:00:00",
  "delta": "activity",
  "pageSize": 40,
  "pages": 2
}
```

Einzelnes Ticket: `datasec_h_dossier` mit derselben `env`. Schreiben immer zweistufig: erst ohne `confirm` (Vorschau), nach OK mit `confirm: true`.

## Was neu ist

- `datasec_h_inbox`, `datasec_h_dossier`, `datasec_h_craftsman`, `datasec_h_attachment`
- `datasec_h_forward`, `datasec_h_attach_document`, `datasec_h_send_mail`
- Bestehende Schreib-Helfer `h_create_ticket`, `h_add_note`, `h_set_state` nehmen `env` optional. Ohne `env` bleibt das bisherige Session-Verhalten.

## Entscheidungen

1. **`env` ist bei jedem neuen Tool Pflicht** (`test` oder `prod`) und schaltet die Prozess-Session für den Call. Kein stiller Fallback auf `DATASEC_ENV`. Ein Key ohne die Umgebung wird abgewiesen.
2. **Schreiben:** `confirm` fehlt oder ist nicht `true` → nur Vorschau, kein SOAP/REST-Write. Danach gilt das bestehende Write-Gate (Rolle, `DATASEC_WRITES_ENABLED`, `DATASEC_REQUIRE_CONFIRM`).
3. **Delta ist clientseitig.** Der verifizierte Ticketfilter ist PARTNERID, KEYWORD, SUBJECT, TICKETNR, S.STATE, LOGIN. Ein `>=` auf CREATE_ON/UPDATE_ON ist nicht abgesichert und wird nicht geraten. Sortierung wird angefragt (`create_on` bzw. `update_on` absteigend). Bei `delta=created` stoppt das Paging, sobald eine absteigend sortierte Seite vor `since` liegt. Sonst `nextCursor`, bis `paging.complete`.
4. **Zähler gelten für die geladene Seite**, nicht für den ganzen Bestand, solange `paging.complete` falsch ist (`counts.scope`).
5. **Historie** (`getTicketsStatesHist`) ist ein Zeitraum-Dump ohne Mandanten- oder Ticketfilter. Die Liste holt ihn nur mit `includeHistory:true` und hängt höchstens 20 Zeilen an Tickets dieser Seite. Das Dossier filtert auf diese Ticketid/Ticketnr (max. 40). Wer den Bearbeiter auf der Liste braucht, liest `createdBy` / `updatedBy` — die liefert die Ticketzeile ohne Dump.
6. **Eingangskanal** wird nicht erfunden. Bekannte Tokens: brief (post/brief), mail (email), callcenter (telefon/phone/anruf), anwaltspost, fax, manuell. Fehlt das Feld, ist `channel` null und es gibt eine Warnung.
7. **Bucket-Priorität:** erledigt (nur am Status, nicht am Wort „erledigt“ im Betreff) → anwalt → handwerkerauftrag → weiterleitung → rueckmeldung_ausstehend → offen. Weitere Treffer stehen in `flags`. Ein gesetzter Postkorb ist ein Korb, keine Weiterleitung. „Mängel“ allein ist kein Handwerkerauftrag — dafür braucht es Handwerker, Reparatur, Instandhaltung oder Monteur in Schlagwort, Betreff oder Kategorie.
8. **Frist / Handwerker** kommen aus den Feldern FRIST, DEADLINE, REMINDERDATE, FAELLIG bzw. HANDWERKER, FIRMA, MONTEUR, oder aus einer Notizzeile `Frist:` / `Firma:`. Sonst null. Überfällig nur mit Frist und ohne Erledigungsbestätigung (Status geschlossen oder Notiz ausgeführt/abgenommen). Erinnerung ab 2 Tagen überfällig, Eskalation ab 7 — das sind lokale Schwellen, keine API-Felder.
9. **Notizen im Handwerker-Tool** nur für die ersten 8 Treffer der Seite (`noteScan`).
10. **Upload** geht über REST `adddocument` (ein Pfad, Indexfelder als JSON). SOAP `insertDoc2_1` bleibt das Roh-Tool `datasec_archive_document_soap`. TICKETARCHIV bleibt gesperrt. Die Vorschau enthält sha256 und Byte-Länge, nicht die Bytes.
11. **PDF-Text** bleibt Default, auch bei `datasec_h_attachment`. `format=file` ist Base64. Über etwa 1 MB (`1_400_000` Base64-Zeichen) kommt `omittedReason: too_large` und die Länge, kein Payload. Kein OCR.
12. **Mail** geht über SOAP `sendTicketMail` (DOKU@WEB V1.9 §2.5.2.23), nicht über die alte V1.7-Annahme. Ohne `confirm:true` nur Vorschau mit Empfängern, Betreff und Text, kein Aufruf. Mit `confirm:true` zuerst das Write-Gate, dann genau ein Versand. Fehlt `SUCCESS=true`, lautet die Meldung „Versand unklar, nicht wiederholen“ — der Helfer sendet nicht erneut.
13. **`h_ask` ruft die neuen Tools nicht auf**, damit der Freitext-Pfad seine Latenz und den 10er-Deckel behält.

## Was die API nicht hergibt

| Gewünscht | Grenze |
|-----------|--------|
| Historie je Ticket oder je Mandant | Nur Zeitraum, gesamter Bestand. Filter passiert hier. |
| Datumsfilter „seit X“ serverseitig | Nicht im abgesicherten Filtersatz. Paging + clientseitiges Delta. |
| Eingangskanal, wenn die Ticket-XML ihn nicht führt | `channel: null`. Nicht aus dem Betreff geraten. |
| Frist, Handwerker, Erledigungsbestätigung als eigene Felder | Oft nicht in der Ticketzeile. Dann nur Notiz, sonst leer. |
| Postkorb = Weiterleitung | LOGIN/Postkorb ist der Korb, nicht der Akt „weitergeleitet“. |
| TICKETARCHIV als Anlagenliste | Bewusst gesperrt (404-Risiko / falscher Belegtyp). |
| OCR von Scans | `textEmpty` + Hinweis auf `format=file`. |
| Unlink, SSO | unverändert nicht in der API. |

## Deploy (nicht ausgeführt)

Dieser Branch ist der **volle Server-Stand**, nicht nur die Steuer-Helfer. Er enthält den Code, der auf SREW19TS05 läuft (`cursor/server-sync`, Commit `93f673f`: `sendTicketMail`, Partner/Adresse, Export/Watch, Archiv, Identities, postkorb-guard) plus die DataSec-Steuer-Helfer. Ein Deploy ersetzt den Dienst mit diesem Baum. Nichts davon weglassen, sonst fehlen Mail, Archiv oder Identitäten.

Always-On auf **SREW19TS05**, Dienst **DatasecMCP** (nssm), Connector bleibt `https://datasec-mcp.johns-jarvis.com/mcp`.

1. Auf dem Server das Arbeitsverzeichnis des Dienstes prüfen: `nssm get DatasecMCP AppDirectory` (typisch unter `C:\ProgramData\datasec-mcp-runtime`).
2. Diesen Branch vollständig auschecken (Server-Code und Helfer). Token- und Key-Dateien nicht aus dem Repo überschreiben.
3. `npm ci` (oder `npm install`) und `npm run build`.
4. `npm test`. Keine Schreibaufrufe gegen prod, keine echten Mails.
5. Poppler: `pdftotext.exe` auf dem PATH des Dienstkontos oder `DATASEC_PDFTOTEXT_PATH` setzen. Sonst kommt bei PDF-Text `extractNote: tool_missing`.
6. `nssm restart DatasecMCP`. Den Tunnel nur neu starten, wenn der Health-Check danach nicht mehr antwortet.
7. Prüfen: `GET /health`, dann ein Read `datasec_h_inbox` mit `"env":"test"`, einem Mandanten und kleinem `pageSize`. Prod-Schreiben und Ticketmail erst nach separater Freigabe, immer mit `confirm:true`.
8. Im Connector die neuen Read-Tools auf Always allow und die Write-Tools (`h_forward`, `h_attach_document`, `h_send_mail`, `datasec_send_ticket_mail`) auf Needs approval lassen.
