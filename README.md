# Lichtstand-Server

Server für die App Lichtstand: Konto, Kontingent, Assistent und Zugang für die eigene KI (MCP). Er läuft auf Supabase (Postgres, Anmeldung, Edge Functions). Es gibt noch kein echtes Projekt, bisher läuft alles nur in der CI.

## Was er heute tut

- **Konto:** Ein anonymes Konto je iPhone, nur mit Einladungscode. Der Hook prüft den Code, ein Trigger zieht ihn ab und ist die zweite Sperre, falls der Hook am echten Projekt nicht eingeschaltet ist.
- **`GET /functions/v1/account`:** Umfang, Verbrauch der Woche, nächster Neustart, übrige Fotos.
- **`DELETE /functions/v1/account`:** Löscht das Konto. Nur die Kostenzeilen bleiben, ohne Bezug zur Person, höchstens 90 Tage.
- **Kontingent:** Vor jeder Anfrage an die KI wird ein Höchstbetrag gebucht, danach die Differenz. Grenzen: je Konto und Woche, alle zusammen je Tag und Monat. Gerechnet wird nur in SQL.
- **Nachtlauf** (3:15 UTC): Konten ohne Kontakt seit 180 Tagen und Anfragen älter als 90 Tage löschen.

Fehler sehen überall so aus: `{"type":"error","code":"quota_used","resets_at":"…"}`. Alle Codes stehen in [http.ts](supabase/functions/_shared/http.ts).

## Testen

Alles läuft in GitHub Actions bei jedem PR ([ci.yml](.github/workflows/ci.yml)). Von Hand, mit Docker, [Deno](https://deno.com) und der [Supabase CLI](https://supabase.com/docs/guides/local-development), nicht auf dem Live-Server:

```bash
deno task pruefen && deno task unit      # ohne Docker
scripts/lokal.sh --wegwerf               # startet den Stapel, ändert config.toml: eigene Kopie des Repos nehmen
deno task integration
deno task gegenprobe                     # nimmt je einen Schutz heraus, der Test muss rot werden
scripts/protokolle.sh                    # kein Einladungscode in den Protokollen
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
4. Asymmetrischer Signaturschlüssel ist aktiv, die alten Schlüssel `anon` und `service_role` sind abgeschaltet.
5. Realtime: öffentlicher Zugriff aus (wird nicht benutzt). Storage: kein Bucket.
6. `GET /account` mit einem echten App-Token ergibt 200. Damit stimmt auch der Aussteller (`iss`).
7. Ab S2: App mitten in einer Antwort schließen, die Zeile in `requests` steht danach auf `done`. Lokal läuft der Worker auch ohne `waitUntil` weiter, die CI beweist das also nicht.
8. `select * from cron.job` zeigt `nachtlauf`, am Tag danach steht in `cron.job_run_details` ein Erfolg.
9. Preise in `intern.prices` gegen die [Preisliste](https://platform.claude.com/docs/en/about-claude/pricing) lesen.

## Was noch fehlt

Assistent und Essensfoto (S2), Abgleich und lesender Zugang für die eigene KI samt Freigabeseite (S3), Ändern über die eigene KI (S4), danach Verlauf, Check-ins, Kalender und Recherche (S5 bis S8). `GET /account` meldet `sync` und `mcp_…` schon als an, die Functions dazu kommen mit S3. Veröffentlichen per GitHub Action aus `main` kommt mit dem echten Projekt.
