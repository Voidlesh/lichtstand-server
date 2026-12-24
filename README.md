# Lichtstand-Server

Server für die App Lichtstand: Konto, Kontingent, Assistent und Zugang für die eigene KI (MCP). Er läuft auf Supabase (Postgres, Anmeldung, Edge Functions). Es gibt noch kein echtes Projekt, bisher läuft alles nur in der CI.

## Was er heute tut

- **Konto:** Ein anonymes Konto je iPhone, nur mit Einladungscode. Der Hook prüft den Code, ein Trigger zieht ihn ab und ist die zweite Sperre, falls der Hook am echten Projekt nicht eingeschaltet ist.
- **`GET /functions/v1/account`:** Umfang, Verbrauch der Woche, nächster Neustart, übrige Fotos.
- **`DELETE /functions/v1/account`:** Löscht das Konto. In unseren Tabellen bleiben nur die Kostenzeilen, ohne Bezug zur Person, höchstens 90 Tage. Supabase Auth notiert die Löschung mit der vollen Kennung des Kontos, in `auth.audit_log_entries` (der Nachtlauf löscht das nach 7 Tagen, Handprüfung 5 schaltet es ab) und im eigenen Protokoll, so lange Supabase es aufbewahrt.
- **Kontingent:** Vor jeder Anfrage an die KI wird ein Höchstbetrag gebucht, danach die Differenz. Grenzen: je Konto und Woche, alle zusammen je Tag und Monat. Gerechnet wird nur in SQL. Meldet sich eine Anfrage 3 Minuten nicht, schließt sie die nächste Anfrage desselben Kontos: Ihre Reservierung gilt dann als Kosten (`expired`), ein später Abschluss bucht nur noch nach oben.
- **Nachtlauf** (3:15 UTC): Konten ohne Kontakt seit 180 Tagen, Anfragen älter als 90 Tage und Einträge im Auth-Protokoll älter als 7 Tage löschen. Scheitert ein Schritt, laufen die anderen trotzdem.
- **`POST /functions/v1/ai`:** Gespräch (`chat`) und Essensschätzung (`meal`) mit Claude, Antwort als Strom. Der Server prüft die Anfrage, reserviert, ruft auf, reicht die Ereignisse unverändert durch und bucht danach. Am Verlauf ändert er nichts, sonst werden die Denkblöcke ungültig. Beispiele für Anfragen und Ströme: [vertrag/1/beispiele](vertrag/1/beispiele).
- **Profil bei Anthropic:** je Konto eines, ohne persönliche Angaben, angelegt beim ersten `GET /account`. Eine Sperre wegen Missbrauchs trifft so nur dieses Konto. Kennt Anthropic die Kennung nicht mehr (Schlüssel aus einer anderen Organisation), löscht der Server sie und fragt einmal ohne. Gibt es das Profil noch, bleibt der Fehler stehen, sonst ließe sich eine Sperre umgehen. Dazu geht mit jeder Anfrage eine zufällige, feste Kennung je Konto mit (`metadata.user_id`), falls sich keine Profile anlegen lassen.

Was eine Anfrage an die KI kostet:

| Ende | Gebucht |
|---|---|
| fertig, abgelehnt (`refusal`) oder zu lang (`max_tokens`) | die gemeldeten Zahlen |
| Ablehnung oder Störung bei Anthropic vor dem Strom (4xx, 500, 529) | 0 |
| 504 vor dem Strom | die Reservierung bleibt stehen, ob Anthropic berechnet, ist unbekannt |
| App legt auf, Zeitgrenze (130 s) oder Abriss mitten in der Antwort | gemeldete Eingabe und Höchstlänge der Ausgabe |
| keine Meldung von Anthropic | die Reservierung bleibt stehen |

Dass die App aufgelegt hat, merkt der Server erst beim nächsten Ereignis. Anthropic schickt auch beim Nachdenken laufend `ping`. Fehlen dann noch die ersten Zahlen, wartet er höchstens 5 s darauf und bricht erst danach ab.

Fotos je Tag zählen nach der letzten Antwort im Verlauf. Wer die App umbaut, kann eine Antwort dahinter erfinden und so mehr Fotos schicken: Ob eine Antwort echt ist, weiß nur Anthropic. Bezahlt werden auch diese Fotos aus dem Wochenkontingent.

Fehler sehen überall so aus: `{"type":"error","code":"quota_used","resets_at":"…"}`. Alle Codes stehen in [http.ts](supabase/functions/_shared/http.ts). Ein abgelaufenes Token ergibt 401 wie ein falsches: Die App erneuert dann zuerst ihr Token und verwirft ihr Konto nie allein wegen 401.

Jeder Strom, der nicht abreißt, endet mit `event: lichtstand`: `done` mit Fassung und Kontingent oder derselbe Fehler wie oben.

## Vertrag mit der App

Werkzeuge, Schema der Mahlzeit und Beispiele kommen aus `Vertrag/` im [App-Repo](https://github.com/voidorga/lichtstand-app) und werden hier nie von Hand geändert:

```bash
deno task vertrag <Commit>      # holt die Kopie nach vertrag/<Nummer>/, behält die letzten drei Nummern
deno task vertrag --pruefen     # läuft in der CI: Kopie gleich wie im Commit und wie auf main der App
```

Die Fassung eines Gesprächs ist Nummer des Vertrags und Nummer der Regeln („1.1“). Ändert sich `chat.md` oder `personas.ts`, muss `PROMPT_NUMBER` steigen, ein Test erinnert daran. Laufende Gespräche bekommen dann `revision_changed`: Die App entfernt die Denkblöcke und schickt einmal neu.

## Testen

Alles läuft in GitHub Actions bei jedem PR ([ci.yml](.github/workflows/ci.yml)). Von Hand, mit Docker, [Deno](https://deno.com) und der [Supabase CLI](https://supabase.com/docs/guides/local-development), nicht auf dem Live-Server:

```bash
deno task pruefen && deno task unit      # ohne Docker
scripts/lokal.sh --wegwerf               # startet den Stapel, ändert config.toml: eigene Kopie des Repos nehmen
deno task integration
deno task gegenprobe                     # nimmt je einen Schutz heraus, der Test muss rot werden
scripts/protokolle.sh                    # keine Codes, Token, Schlüssel oder Inhalte in den Protokollen
```

Kein Test ruft die echte KI auf. Anthropic spielt [tests/nachgestellt/anthropic.ts](tests/nachgestellt/anthropic.ts): Es lehnt ab wie das Original (auch veränderte Denkblöcke) und liefert vorgegebene Ströme und Fehler. Fragen, Antworten und Fehlertexte tragen die Marke `GEHEIM-`, nach der `protokolle.sh` sucht. `tests/functions/buchung` bucht wie der Assistent, ruft aber keine KI. `lokal.sh` kopiert sie dazu, veröffentlicht wird sie nie.

## Betreiben

Secrets der Functions: `ANTHROPIC_API_KEY`. `ANTHROPIC_BASE_URL`, `AI_TIME_LIMIT_MS` und `AUTH_ISSUER` gibt es nur in den Tests. Veröffentlichen mit `supabase functions deploy --use-docker`: `ai` und `account` messen je rund 35 MB, die CLI lädt sie mit Brotli komprimiert hoch (rund 3 MB) und nennt diese Größe „script size“ ([deploy.ts](https://github.com/supabase/cli/blob/v3.8.0/apps/cli/src/shared/functions/deploy.ts)). Die Grenze ist 20 MB, ohne `--use-docker` 5 MB.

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
8. App mitten in einer Antwort schließen, die Zeile in `requests` steht danach auf `done`. Lokal läuft der Worker auch ohne `waitUntil` weiter, die CI beweist das also nicht.
9. `select * from cron.job` zeigt `nachtlauf`, am Tag danach steht in `cron.job_run_details` ein Erfolg.
10. Preise in `intern.prices` und `intern.long_prices` gegen die [Preisliste](https://platform.claude.com/docs/en/about-claude/pricing) lesen.

11. Beide Functions lassen sich veröffentlichen, und `ai` findet `chat.md`: Eine Frage wird beantwortet.
12. In der Claude Console ist eine eigene Monatsgrenze gesetzt. Ihr Fehler hat keinen Code, der Server erkennt ihn am Text der Anleitung ([anthropic.ts](supabase/functions/_shared/anthropic.ts)).
13. Nach dem ersten `GET /account` steht in `accounts.anthropic_profile` eine Kennung. Laut [Anleitung](https://platform.claude.com/docs/en/manage-claude/user-profiles/attribute-requests) braucht das Anlegen einen Zugang über Workload Identity Federation oder OAuth mit `workspace:developer`. Mit einem gewöhnlichen API-Schlüssel bleibt das Feld vielleicht leer: Der Assistent geht dann trotzdem, und Anthropic kann ein Konto nur noch an der zufälligen Kennung in `metadata.user_id` unterscheiden.
14. Mit echtem Schlüssel, nur mit Levis OK und unter 1 $: 5 Fragen, 1 Foto, 1 Plan. Zeit bis zum ersten Zeichen, längste Antwort, Treffer im Zwischenspeicher und Kosten hier eintragen.

Bekannt und ohne Folgen: Ein App-Token kann über `PUT /auth/v1/user` eigene Metadaten und vielleicht eine E-Mail-Adresse setzen. Ein neues Konto entsteht dabei nicht, und der Server liest diese Felder nie. Dabei muss es bleiben.

## Was noch fehlt

Abgleich und lesender Zugang für die eigene KI samt Freigabeseite (S3), Ändern über die eigene KI (S4), danach Verlauf, Check-ins, Kalender und Recherche (S5 bis S8). `GET /account` meldet `sync` und `mcp_…` schon als an, die Functions dazu kommen mit S3. Veröffentlichen per GitHub Action aus `main` kommt mit dem echten Projekt.
