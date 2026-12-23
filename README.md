# Lichtstand-Server

Server für die App Lichtstand: Konto, Kontingent, Assistent und Zugang für die eigene KI (MCP). Er läuft auf Supabase (Postgres, Anmeldung, Edge Functions). Es gibt noch kein echtes Projekt, bisher läuft alles nur in der CI.

## Was er heute tut

- **Konto:** Ein anonymes Konto je iPhone, nur mit Einladungscode. Der Hook prüft den Code, ein Trigger zieht ihn ab und ist die zweite Sperre, falls der Hook am echten Projekt nicht eingeschaltet ist.
- **`GET /functions/v1/account`:** Umfang, Verbrauch der Woche, nächster Neustart, übrige Fotos.
- **`DELETE /functions/v1/account`:** Löscht das Konto. In unseren Tabellen bleiben nur die Kostenzeilen, ohne Bezug zur Person, höchstens 90 Tage. Supabase Auth notiert die Löschung mit der vollen Kennung des Kontos, in `auth.audit_log_entries` (der Nachtlauf löscht das nach 7 Tagen, Handprüfung 5 schaltet es ab) und im eigenen Protokoll, so lange Supabase es aufbewahrt.
- **Kontingent:** Vor jeder Anfrage an die KI wird ein Höchstbetrag gebucht, danach die Differenz. Grenzen: je Konto und Woche, alle zusammen je Tag und Monat. Gerechnet wird nur in SQL. Meldet sich eine Anfrage 3 Minuten nicht, schließt sie die nächste Anfrage desselben Kontos: Ihre Reservierung gilt dann als Kosten (`expired`), ein später Abschluss bucht nur noch nach oben.
- **Nachtlauf** (3:15 UTC): Konten ohne Kontakt seit 180 Tagen, Anfragen älter als 90 Tage und Einträge im Auth-Protokoll älter als 7 Tage löschen.

Fehler sehen überall so aus: `{"type":"error","code":"quota_used","resets_at":"…"}`. Alle Codes stehen in [http.ts](supabase/functions/_shared/http.ts). Ein abgelaufenes Token ergibt 401 wie ein falsches: Die App erneuert dann zuerst ihr Token und verwirft ihr Konto nie allein wegen 401.

## Testen

Alles läuft in GitHub Actions bei jedem PR ([ci.yml](.github/workflows/ci.yml)). Von Hand, mit Docker, [Deno](https://deno.com) und der [Supabase CLI](https://supabase.com/docs/guides/local-development), nicht auf dem Live-Server:

```bash
deno task pruefen && deno task unit      # ohne Docker
scripts/lokal.sh --wegwerf               # startet den Stapel, ändert config.toml: eigene Kopie des Repos nehmen
deno task integration
deno task gegenprobe                     # nimmt je einen Schutz heraus, der Test muss rot werden
scripts/protokolle.sh                    # keine Codes, Token oder Schlüssel in den Protokollen
```

`tests/functions/buchung` bucht wie später der Assistent, ruft aber keine KI. `lokal.sh` kopiert sie dazu, veröffentlicht wird sie nie.

## Betreiben

Mit `SUPABASE_URL` und `SUPABASE_SECRET_KEY` in der Umgebung:

```bash
deno run -EN scripts/einladung.ts alle            # Code für eine Person, 14 Tage gültig
deno run -EN scripts/schalter.ts ai off           # KI aus, wirkt bei der nächsten Anfrage
deno run -EN scripts/konto-loeschen.ts            # Konten zeigen, mit Kennung löschen
```

## Am echten Projekt von Hand prüfen

Die CI prüft den lokalen Stapel. Diese Einstellungen liegen im Dashboard und können davon abweichen:

1. Hook „Before User Created“ zeigt auf `intern.check_invite`. Anmeldung ohne Code ergibt 403 `invite_invalid`, nicht 500.
2. Anonyme Anmeldung an, E-Mail, Telefon und alle Anbieter aus, Grenze 30 je Stunde und IP.
3. Freigegebene Schemas: nur `public`. [rechte.sql](scripts/rechte.sql) im SQL-Editor ergibt keine Zeile.
4. Asymmetrischer Signaturschlüssel ist aktiv, die alten Schlüssel `anon` und `service_role` sind abgeschaltet. Einmal den Schlüssel wechseln, zwischen Anlegen und Umschalten 20 Minuten warten (die Functions merken sich die Schlüssel 10 Minuten): `GET /account` geht mit einem neuen Token weiter, ohne 401.
5. „Write audit logs to the database“ ist aus ([Anleitung](https://supabase.com/docs/guides/auth/audit-logs)). Danach bringt eine Anmeldung keine neue Zeile in `auth.audit_log_entries`.
6. Realtime: öffentlicher Zugriff aus (wird nicht benutzt). Storage: kein Bucket.
7. `GET /account` mit einem echten App-Token ergibt 200. Damit stimmt auch der Aussteller (`iss`).
8. Ab S2: App mitten in einer Antwort schließen, die Zeile in `requests` steht danach auf `done`. Lokal läuft der Worker auch ohne `waitUntil` weiter, die CI beweist das also nicht.
9. `select * from cron.job` zeigt `nachtlauf`, am Tag danach steht in `cron.job_run_details` ein Erfolg.
10. Preise in `intern.prices` und `intern.long_prices` gegen die [Preisliste](https://platform.claude.com/docs/en/about-claude/pricing) lesen.

Bekannt und ohne Folgen: Ein App-Token kann über `PUT /auth/v1/user` eigene Metadaten und vielleicht eine E-Mail-Adresse setzen. Ein neues Konto entsteht dabei nicht, und der Server liest diese Felder nie. Dabei muss es bleiben.

## Was noch fehlt

Assistent und Essensfoto (S2), Abgleich und lesender Zugang für die eigene KI samt Freigabeseite (S3), Ändern über die eigene KI (S4), danach Verlauf, Check-ins, Kalender und Recherche (S5 bis S8). `GET /account` meldet `sync` und `mcp_…` schon als an, die Functions dazu kommen mit S3. Veröffentlichen per GitHub Action aus `main` kommt mit dem echten Projekt.
