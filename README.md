# Lichtstand-Server

Server für die App Lichtstand: Konto, Kontingent, Assistent und Zugang für die eigene KI (MCP). Er läuft auf Supabase (Postgres, Anmeldung, Edge Functions). Das echte Projekt gibt es seit dem 25.12.2026, Adresse und Einstellungen stehen im Dashboard. Was dort eingeschaltet ist, zeigt `scripts/schalter.ts`.

## Was er heute tut

- **Konto:** Mit Apple ohne Code, dafür ohne KI (Stufe `ohne_ki`), oder anonym mit Einladungscode wie in älteren Fassungen der App. Der Hook prüft, ein Trigger ist die zweite Sperre, falls der Hook am echten Projekt nicht eingeschaltet ist. Mehr unter [Mit Apple anmelden](#mit-apple-anmelden).
- **`GET /functions/v1/account`:** Umfang, Verbrauch der Woche, nächster Neustart, übrige Fotos, Freigabe-Nummer je Bereich, ob ein Code fehlt (`needs_invite`) und ob Apple verknüpft ist (`apple`).
- **`POST /functions/v1/account/invite`:** Löst einen Code ein (`{"code"}`) und antwortet wie `GET`. Je Konto zählt ein Code einmal, eine bessere Stufe bleibt, nach 10 falschen Codes am Tag (Berlin) ist bis Mitternacht Schluss.
- **`DELETE /functions/v1/account`:** Löscht das Konto, bei Apple-Konten samt Widerruf der Anmeldung. In unseren Tabellen bleiben nur die Kostenzeilen, ohne Bezug zur Person, höchstens 90 Tage. Supabase Auth notiert die Löschung mit der vollen Kennung des Kontos, in `auth.audit_log_entries` (der Nachtlauf löscht das nach 7 Tagen, Handprüfung 5 schaltet es ab) und im eigenen Protokoll, so lange Supabase es aufbewahrt. Auch bei gewöhnlichen Aufrufen steht die volle Kennung in den Protokollen von Supabase: im Pfad der Aufrufe an Datenbank und Auth (`edge_logs`) und bei jeder Anmeldung (`auth_logs`), dort und in `function_edge_logs` auch die IP-Adresse. Unsere eigenen Zeilen kürzen sie auf 8 Zeichen, Inhalte stehen in keinem Protokoll.
- **Kontingent:** Vor jeder Anfrage an die KI wird ein Höchstbetrag gebucht, danach die Differenz. Grenzen: je Konto und Woche, alle zusammen je Tag und Monat. Gerechnet wird nur in SQL. Meldet sich eine Anfrage 3 Minuten nicht, schließt sie die nächste Anfrage desselben Kontos: Ihre Reservierung gilt dann als Kosten (`expired`), ein später Abschluss bucht nur noch nach oben.
- **Nachtlauf** (3:15 UTC): Konten ohne Kontakt seit 180 Tagen (Kontakt ist `GET /account` oder ein übertragener Bereich), Anfragen älter als 90 Tage, Einträge im Auth-Protokoll älter als 7 Tage, seit 30 Tagen nicht erneuerte Bereiche, alte Codes, vor 30 Tagen getrennte Verbindungen und Änderungen nach 30 Tagen löschen. Scheitert ein Schritt, laufen die anderen trotzdem.
- **`POST /functions/v1/ai`:** Gespräch (`chat`), Essensschätzung (`meal`), Karten (`cards`) und Recherche im Netz (`research`) mit Claude, Antwort als Strom. Der Server prüft die Anfrage, reserviert, ruft auf, reicht die Ereignisse unverändert durch und bucht danach. Am Verlauf ändert er nichts, sonst werden die Denkblöcke ungültig. Beispiele für Anfragen und Ströme: [vertrag/1/beispiele](vertrag/1/beispiele).
- **Profil bei Anthropic:** je Konto eines, ohne persönliche Angaben, angelegt beim ersten `GET /account` mit einer Stufe, die KI enthält. Eine Sperre wegen Missbrauchs trifft so nur dieses Konto. Kennt Anthropic die Kennung nicht mehr (Schlüssel aus einer anderen Organisation), vergisst der Server sie und fragt einmal ohne. Gibt es das Profil noch, bleibt der Fehler stehen, sonst ließe sich eine Sperre umgehen. Dazu geht mit jeder Anfrage eine zufällige, feste Kennung je Konto mit (`metadata.user_id`), falls sich keine Profile anlegen lassen. Verschwindet ein Konto, egal ob über die App, den Nachtlauf oder `konto-loeschen.ts`, merkt ein Trigger die Kennung in `deleted_profiles` vor. Jeder Aufruf von `account` löscht nebenher bis zu fünf davon bei Anthropic. Was scheitert, steht als `profile_not_deleted` im Protokoll und kommt nach einer Stunde wieder dran.
- **`/functions/v1/sync`:** Das iPhone überträgt Bereiche, die der Nutzer für seine eigene KI freigibt (`PUT /sync/areas/<Bereich>`, immer ganz). Angenommen wird nur die Form aus dem Vertrag. Zyklus, Laborwerte, Blutzucker und Blutdruck haben dort kein Feld und ergeben 400. Gespeichert wird verschlüsselt (AES-256-GCM, je Konto ein eigener Schlüssel aus `DATA_KEY`). Das schützt Datenbank und Sicherungen; der Server selbst kann die Werte lesen, sonst könnte er der KI nicht antworten. `DELETE /sync/areas/<Bereich>` löscht einen Bereich und nimmt ihn allen Verbindungen, `DELETE /sync` löscht alles und trennt alle. Jedes `PUT` trägt die Freigabe-Nummer des Bereichs (`sharing`, aus `GET /account`). Beide `DELETE` erhöhen sie, mit einer alten Nummer kommt 409 `sharing_stopped`. So ist egal, wie lange eine Anfrage unterwegs war.
- **`/functions/v1/connect`:** verbindet eine KI, ändert ihre Rechte, trennt sie. Ablauf unten.
- **`/functions/v1/mcp`:** der Zugang für die verbundene KI. Sie sieht nur Werkzeuge ihrer Bereiche, ändernde nur mit Schreibrecht für den Bereich. Höchstens 60 Aufrufe je Minute und 1000 am Tag. Die Hinweise an die KI (`guide`) schreibt der Server, Text der App an dieser Stelle verwirft er (Schema 1) oder lehnt ihn ab (Schema 2). Ließ das iPhone Älteres weg, weil es zu viel wurde (`is_shortened`), steht das in `note`. Fehlen deshalb die Kraftwerte, gibt es eine Meldung statt einer leeren Liste. `partial_day` nennt den Tag, der beim Übertragen noch lief, wenn er in der Antwort steht.

Was eine Anfrage an die KI kostet:

| Ende | Gebucht |
|---|---|
| fertig, abgelehnt (`refusal`) oder zu lang (`max_tokens`) | die gemeldeten Zahlen |
| Ablehnung oder Störung bei Anthropic vor dem Strom (4xx, 500, 529) | 0 |
| 504 vor dem Strom | die Reservierung bleibt stehen, ob Anthropic berechnet, ist unbekannt |
| App legt auf, Zeitgrenze (130 s) oder Abriss mitten in der Antwort | gemeldete Eingabe und Höchstlänge der Ausgabe |
| keine Meldung von Anthropic | die Reservierung bleibt stehen |
| Recherche: fertig, abgelehnt, zu lang oder aufgelegt | die gemeldeten Zahlen und 0,01 $ je Suche |
| Recherche: Zahl der Suchen fehlt | die gemeldeten Token und drei Suchen |
| Recherche: Zeitgrenze oder Abriss, oder nach Treffern fehlt die Eingabe am Ende | die Reservierung bleibt stehen, wie viel Claude gelesen hat, meldet dann niemand |

Dass die App aufgelegt hat, merkt der Server erst beim nächsten Ereignis. Anthropic schickt auch beim Nachdenken laufend `ping`. Fehlen dann noch die ersten Zahlen, wartet er höchstens 5 s darauf und bricht erst danach ab. Eine Recherche läuft nach dem Auflegen zu Ende, damit ihre Kosten feststehen, wird aber nicht mehr fortgesetzt.

Fotos je Tag zählen nach der letzten Antwort im Verlauf. Wer die App umbaut, kann eine Antwort dahinter erfinden und so mehr Fotos schicken: Ob eine Antwort echt ist, weiß nur Anthropic. Bezahlt werden auch diese Fotos aus dem Wochenkontingent.

Fehler sehen überall so aus: `{"type":"error","code":"quota_used","resets_at":"…"}`. Alle Codes stehen in [http.ts](supabase/functions/_shared/http.ts). Ein abgelaufenes Token ergibt 401 wie ein falsches: Die App erneuert dann zuerst ihr Token und verwirft ihr Konto nie allein wegen 401.

Jeder Strom, der nicht abreißt, endet mit `event: lichtstand`: `done` mit Fassung und Kontingent oder derselbe Fehler wie oben.

## Mit Apple anmelden

Die genauen Aufrufe für die App stehen in der Absprache mit ihr, hier das Warum.

- **Anmelden:** Die App tauscht das Token von Apple direkt bei Supabase Auth (`/auth/v1/token?grant_type=id_token`). Ohne Code geht das nur, wenn Supabase Auth selbst Apple als Anbieter einträgt (`raw_app_meta_data`). Was ein Client mitschickt (`user_metadata`), ist nie ein Beleg.
- **Alte Konten:** Derselbe Aufruf mit `link_identity: true` und dem App-Token verknüpft Apple mit einem anonymen Konto. Es bleibt dasselbe Konto mit Stufe, Freigaben und Verbindungen. Gehört das Apple-Konto schon zu einem anderen, kommt 422 `identity_already_exists` und nichts ändert sich. Je Konto geht ein Apple-Konto.
- **Von Apple bleibt nur die Kennung (`sub`).** Trigger auf `auth.users` und `auth.identities` streichen E-Mail, Telefon und Metadaten, bevor sie gespeichert sind. Schickt Apple doch eine E-Mail mit, steht sie höchstens in der Antwort und im ersten Token dieser Anmeldung, also beim Nutzer selbst. Das ist auch ein Schutz: Supabase Auth hängt eine neue Anmeldung sonst von selbst an ein vorhandenes Konto mit derselben Adresse. Wer sie vorher besetzt, bekäme das fremde Konto.
- **Löschen:** Der Server speichert kein Token von Apple. Die App schickt einen frischen Autorisierungscode, der Server tauscht ihn und widerruft das Ergebnis sofort. Gelöscht wird zuerst und immer. Danach heißt es `{"apple_revoked": true}` nur, wenn Apple es bestätigt hat. Fehlt der Schlüssel, der Code oder eine Antwort innerhalb von 10 s, steht dort `false` und im Protokoll `apple_not_revoked`. Der Nachtlauf und `konto-loeschen.ts` haben keinen Code und widerrufen nichts: Die Person kann es in den Einstellungen ihres iPhones selbst.
- **Gesperrte Konten** dürfen sich löschen, das bleibt immer möglich, und eine Kennung behalten wir dafür nicht. Wer sich danach wieder mit Apple anmeldet, ist also nicht mehr gesperrt. Das neue Konto hat ohne Code keine KI. Bei Missbrauch deshalb mit dem Konto [auch den Code sperren](#konto-und-code-sperren), sonst löst ihn die Person einfach neu ein.
- **Nach 180 Tagen ohne Kontakt** ist das Konto weg. Wer sich danach mit Apple anmeldet, bekommt ein neues ohne KI. Freigaben und Verbindungen sind fort, ein Code zählt neu.

Seit Konten ohne Code entstehen, begrenzen das:

| Was | Grenze |
|---|---|
| Neue Konten ohne Code | 100 am Tag, alle zusammen (Schalter `daily_new_accounts`, `0` schließt). Danach 429 `signups_full`, vorhandene melden sich weiter an. Dazu die Grenze von Supabase Auth: 150 Anmeldungen je IP in 5 Minuten |
| KI | keine: 403 `invite_required`, bevor etwas gebucht ist |
| Speicher je Konto | 9 Bereiche zu höchstens 256 KB, nach 30 Tagen ohne Erneuern gelöscht |
| Verbindungen je Konto | 20 gleichzeitig, dazu die Grenzen für Aufrufe und Änderungen |
| Codes raten | 10 falsche am Tag je Konto |

Nicht begrenzt ist, wie oft ein Konto `PUT /sync` oder `GET /account` aufruft. 100 volle neue Konten am Tag wären rund 230 MB, die Datenbank im kostenlosen Tarif fasst 500 MB: Bei auffälligem Wachstum `daily_new_accounts` senken.

Die 100 gelten für alle zusammen. Sind sie erreicht, auch durch jemanden mit vielen Apple-Konten, kommt bis Mitternacht (Berlin) niemand Neues ohne Code herein. Anheben wirkt sofort: `deno run -EN scripts/schalter.ts daily_new_accounts 300`.

### Einrichten

Nur der Besitzer, weil es seine Anmeldung bei Apple braucht:

1. [Apple Developer](https://developer.apple.com/account/resources), Identifiers: Bei der Kennung der App „Sign in with Apple“ einschalten.
2. Keys: neuen Schlüssel mit „Sign in with Apple“ für diese App anlegen. Die `.p8`-Datei gibt es nur einmal. Key ID und Team ID notieren. Datei nie einchecken.

Das kann auch ein Agent mit Zugang zum Supabase-Projekt, in dieser Reihenfolge:

3. `supabase db push --remote --dry-run` zeigt nur `0010_apple_konten.sql`, dann `supabase db push --remote --yes`.
4. `supabase functions deploy --use-api`.
5. `supabase secrets set APPLE_CLIENT_ID=<Bundle ID> APPLE_TEAM_ID=<Team ID> APPLE_KEY_ID=<Key ID> APPLE_PRIVATE_KEY="$(cat AuthKey_….p8)"`. Fehlt der Schlüssel noch, geht alles andere trotzdem, nur der Widerruf nicht.
6. `scripts/live.ts` muss „alles grün“ melden.
7. Erst jetzt im Dashboard unter Authentication, Sign In / Providers, Apple einschalten: als Client ID nur die Bundle ID, das Secret bleibt leer (es ist für den Weg über den Browser). „Allow manual linking“ bleibt aus.
8. Handprüfungen 24 bis 26, danach die App veröffentlichen.

Ist Apple vor Schritt 3 an, entsteht trotzdem kein Konto: Der alte Hook verlangt einen Code.

**Rückweg:** `scripts/schalter.ts daily_new_accounts 0` stoppt neue Konten, vorhandene bleiben benutzbar. Apple als Anbieter ausschalten sperrt auch deren Anmeldung, laufende Sitzungen gelten weiter. Die Functions lassen sich auf den Stand davor zurücksetzen, die Migration bleibt: Alte Functions und alte Apps laufen damit. Eine Lücke hat das: Alte Functions kennen `invite_required` nicht und antworten Konten ohne Code bei der KI mit 500 `internal`. Gebucht wird dabei nichts, einen Code einlösen geht dann auch nicht.

## Eigene KI verbinden

1. Zuerst der Code: Die App holt ihn (`POST /connect/pairings`, 10 Minuten gültig) und zeigt ihn.
2. Erst danach startet der Nutzer die Verbindung in Claude oder ChatGPT, sonst kommt `started_before`. Supabase Auth öffnet unsere Seite ([seite/](seite)), dort gibt er den Code ein.
3. Die Seite zeigt eine Zahl von 10 bis 99. Er tippt sie in der App ein, ein Versuch. Erst dann bekommt die App die Kennung des Vorgangs.
4. Er wählt in der App die Bereiche und erlaubt. Die App stimmt mit ihrem eigenen Token bei Supabase Auth zu und gibt die Adresse zum Zurückspringen an `POST /connect/approve`. Nur das Fenster mit der Zahl bekommt sie, 60 Sekunden lang, auch mehrmals, falls eine Antwort verloren geht.

Die Zustimmung gibt es also nur auf dem iPhone. Ein Token für die KI stellt der Hook `intern.set_audience` nur aus, solange die Verbindung besteht, und es gilt nur für `mcp`. Trennen, Rechte verkleinern und Löschen wirken beim nächsten Aufruf und gehen auch mit ausgeschaltetem Zugang oder gesperrtem Konto.

| Angriff | Was passiert | Was bleibt |
|---|---|---|
| Jemand schickt dir den Link seiner Verbindung | Älter als dein Code: `started_before`, der Code ist verbraucht. Beginnt er live danach: Der Rücksprung landet in deinem Browser, `poll` hat nur dein Fenster | Claude und ChatGPT müssen einen fremden `state` ablehnen, Handprüfung 18 |
| Jemand löst deinen Code zuerst ein | Die App verlangt eine Zahl, die auf deiner Seite nicht steht. Löst du danach selbst ein: `used_twice`, beide raus | Raten: 1 von 90, ein Versuch. Wer dir die Zahl live nennt, kommt durch, dagegen steht der Warnsatz |
| Gefälschter Name „Claude“ | Nur ganze Adressen der Liste ([redirects.ts](supabase/functions/_shared/redirects.ts)). Welcher Dienst es ist, sagt die Adresse, der Name steht als eigene Angabe daneben | Ein fremdes Programm auf dem eigenen Computer kann `localhost` benutzen |
| Altes Browserfenster | Vorgang abgelaufen oder älter als der Code: abgelehnt. `poll` gilt nur 60 Sekunden nach „Erlauben“ und nur in diesem Fenster, die Seite steht nicht im Verlauf | – |
| Nachgebaute Seite | Ein Aufruf aus dem Browser einer fremden Seite wird abgelehnt | Reicht ihr Server Code und Zahl weiter, ist das nicht zu erkennen. Deshalb zeigt die App: „Die Zahl muss auf `<Adresse>` stehen.“ |

Was die App dabei beachten muss:

- **Reihenfolge zeigen:** erst den Code holen, dann die Verbindung in der KI starten. Neben der Zahl stehen die Adresse der Seite und der Name der KI.
- **Freigabe-Nummer:** Beginnt der Nutzer eine Freigabe, holt die App `sharing` mit `GET /account`, merkt sich die Zahl je Bereich und schickt sie bei jedem `PUT` mit. Nach 409 `sharing_stopped` nicht mit einer neuen Zahl wiederholen: Die holt sie erst, wenn der Nutzer wieder freigibt.
- **Nach dem Trennen und nach `DELETE /sync`** für jede Verbindung die Zustimmung widerrufen (`DELETE /auth/v1/user/oauth/grants?client_id=…`). Ohne Verbindung gibt es auch so kein Token. Beim Erneuern bekommt die KI 403 `not_connected`, nach dem Widerruf 400 `refresh_token_not_found`. Das übliche `invalid_grant` kann der Hook nicht liefern (probiert: Supabase übernimmt nur Status und Text), manche KI meldet deshalb nur einen allgemeinen Fehler.
- **Doppelte Verbindungen:** Claude meldet sich beim neuen Verbinden als neues Programm an, die alte Verbindung bleibt gültig. Die App sollte anbieten, sie zu trennen.
- **Journal:** Wer nur das Journal freigibt, gibt über `insights` auch dessen Wirkung auf HRV und Schlaf frei.

Programme, die nie verbunden waren, löscht der Server nach 90 Tagen, früher verbundene 180 Tage nach dem letzten Trennen.

## Ändern über die eigene KI

Die KI ändert nichts selbst. Der Server prüft den Auftrag gegen den Vertrag, hält ihn verschlüsselt bereit und antwortet „wartet auf das iPhone“. Ausgeführt ist er erst, wenn das iPhone das meldet.

- **`GET /sync/changes`:** wartende Änderungen in der Reihenfolge des Eingangs, höchstens 50 je Mal: `id`, `connection_id`, `action`, `args`, `created_at` und `base` (Stand der Werte, die diese KI zuletzt gelesen hat).
- **`POST /sync/changes/{id}`:** `{"state", "reason"}`. Erlaubte Gründe stehen in [changes.ts](supabase/functions/_shared/changes.ts), freien Text gibt es nicht. Dieselbe Meldung zweimal ergibt wieder 204.

| Zustand | Bedeutung | Danach möglich |
|---|---|---|
| `waiting` | liegt bereit, die KI sieht `waiting_for_iphone` | alles |
| `needs_confirmation` | das iPhone fragt den Nutzer | `applied`, `rejected`, `undone`. Eine Rücknahme ist auch hier möglich |
| `applied` | ausgeführt | `undone` |
| `rejected`, `undone` | abgelehnt, zurückgenommen | – |
| `expired` | 7 Tage ohne Ausführung | `applied`, `rejected`, `undone`, falls es vorher geschah und die Meldung spät kommt |
| `discarded` | Recht entzogen, die KI sieht `rejected` | wie `expired` |

Rückwärts ergibt 409 `change_closed`. Mit der ersten Meldung löscht der Server den Inhalt, nach 30 Tagen die ganze Zeile. Zeigt eine jüngere Rücknahme auf sie, bleibt sie so lange wie diese. Trennen und `DELETE /sync` löschen alle Änderungen der Verbindung sofort, Verkleinern und `DELETE /sync/areas/<Bereich>` verwerfen die wartenden. Ein Trigger erledigt das in derselben Transaktion. Ein Auftrag, der dabei unterwegs ist, trägt die Nummer der Rechte von seinem Beginn und wird abgelehnt.

Derselbe Aufruf derselben KI innerhalb von 60 Sekunden ergibt dieselbe Änderung, damit eine verlorene Antwort nichts verdoppelt. Das gilt nicht, wenn die erste abgelehnt oder zurückgenommen ist. Was einen Wert setzt (`set_journal_entry`, `set_plan_status`, `change_plan`, `save_routine` mit `id`), muss dafür die neueste Änderung im Bereich sein: Bei „4, 5, doch 4“ kommen alle drei an. Je Verbindung gehen 100 Änderungen am Tag (Berlin) und 50 offene, auch Unbestätigtes zählt. Rücknahmen zählen nie.

Nach drei abgelehnten Rücknahmen derselben Änderung (`rejected` mit `declined`) nimmt der Server keine weitere an: „Die Person möchte das behalten.“ Andere Gründe wie `internal` zählen nicht.

Vor dem Annehmen prüft der Server auch, was das Schema nicht ausdrückt ([possible.ts](supabase/functions/mcp/possible.ts)): echte Tage, nichts später als übermorgen, Planbeginn an einem Montag und frühestens in der laufenden Woche, bekannte Übungen (`eigen-…` geht durch), Halteübungen mit `seconds` und alle anderen mit `reps`, Pläne mit mindestens einer Einheit und ohne fehlende oder doppelt belegte Woche, `rename` und `update` mit etwas zum Ändern, keine versteckten Zeichen in Texten. Mengen je Getränk (`variants`), Skalen im Journal (`journal_tags[].value`), „höchstens 30 Tage zurück“ und die Grenzen für Pläne (`limits`) liest er aus dem Vertrag. Weil er die Zeitzone nicht kennt, lässt er bei Tagen einen mehr zu, dort entscheidet das iPhone. Eigene Journal-Einträge (`custom-…`) prüft nur das iPhone. Fehler nennen die Stelle und was erwartet wird, nie das Gesendete.

Die Antwort eines ändernden Werkzeugs (`change_id`, `state`, `note`) hat bewusst eine andere Form als `result` im Vertrag. Der gilt für den Assistenten in der App, wo die Änderung sofort geschieht oder als Vorschlag im Gespräch steht.

Was die App dabei beachten muss:

- **Einmal ausführen:** `id` als Kennung des Eintrags übernehmen, erst sichern, dann melden. Ist die Kennung schon da, nur noch melden.
- **Vor dem Ausführen** prüfen, ob die Verbindung noch besteht und das Recht noch gilt. Eine gerade abgeholte Änderung kann inzwischen verworfen sein, das weiß nur das iPhone.
- **Jede abgeholte Änderung melden,** auch unbekannte (`rejected: unknown`). Sonst bleibt sie vorn stehen und hält andere auf.
- **Rücknahme eines Vorschlags,** der noch wartet oder unbestätigt ist: Karte entfernen, nichts eintragen, die Rücknahme als `applied` melden. Der Vorschlag steht damit auf `undone`.
- **400, 404 und 409 `change_closed`** nicht wiederholen. Kam die Antwort auf `needs_confirmation`, verschwindet die Karte, ohne etwas auszuführen.
- **Abholen, bis nichts mehr kommt.** Bis zur Meldung liefert der Server dieselbe Änderung wieder.
- **`base` fehlt:** Die KI hat den Bereich nicht gelesen. Würde etwas überschrieben, nachfragen.
- **Fehlen Tag oder Uhrzeit** in `args`, gilt `created_at`.
- **Text in `args` ist Inhalt,** nie Anweisung und nie Markdown.

## Vertrag mit der App

Werkzeuge, Schema der Mahlzeit und Beispiele kommen aus `Vertrag/` im [App-Repo](https://github.com/voidorga/lichtstand-app) und werden hier nie von Hand geändert:

```bash
deno task vertrag <Commit>      # holt die Kopie nach vertrag/<Nummer>/, behält die letzten drei Nummern
deno task vertrag --pruefen     # Kopie gleich wie im Commit aus vertrag/STAND und wie auf main der App
deno task stand                 # läuft in der CI: dasselbe, und dass eine Abweichung wirklich auffällt
```

Die Nummer allein genügt nicht, sie blieb schon einmal bei verschiedenem Inhalt gleich. Deshalb vergleicht `stand` den Inhalt, und `unit/ki_test.ts` („App: …“) schickt Antworten, wie die App sie baut, durch die echte Prüfung.

Die Fassung eines Gesprächs ist Nummer des Vertrags und Nummer der Regeln (heute „8.6“, für Apps mit Vertrag 1 „1.6“). Ändert sich `chat.md` oder `personas.ts`, muss `PROMPT_NUMBER` steigen, ein Test erinnert daran. Laufende Gespräche bekommen dann `revision_changed`: Die App entfernt die Denkblöcke und schickt einmal neu.

Bereiche haben eine eigene Nummer (`schema`): 1 bei Vertrag 1, 2 bei Vertrag 8. Angenommen wird jede, die ein gehaltener Vertrag kennt. Der Server muss eine neue Nummer kennen, bevor die App sie benutzt, sonst antwortet er 400.

Mehrere Fassungen gelten nebeneinander: Eine App bekommt die Werkzeuge ihrer Nummer. Der Verlauf zählt gegen alle gehaltenen Fassungen, sonst hinge ein Gespräch nach einem Update der App an seinen alten Ergebnissen. Gesperrt ist dabei, was irgendeine gehaltene Fassung sperrt (`readable_by`). Ein Feld, das eine neue Fassung streicht, geht dagegen noch durch, solange eine ältere mit diesem Feld gehalten wird. Soll es sofort weg sein, muss auch die ältere Fassung gehen. Eine neue Sperre beendet sofort jedes laufende Gespräch, in dem der Eintrag vorkommt. Apps mit älterer Fassung scheitern dann auch in neuen Gesprächen, solange sie ihn senden. Verschwindet eine Fassung (mehr als drei), können Gespräche aus ihrer Zeit nicht weitergehen.

`assistant_note` (ab Vertrag 8) ist ein Satz nur für den Assistenten in der App, der Server hängt ihn dort an die Beschreibung des Werkzeugs an. Eine verbundene KI bekommt von einem Werkzeug nur, was `toolOf` in `mcp.ts` aufzählt. Bringt ein Vertrag ein Feld mit, das der Server nicht kennt, wird ein Test rot: Dann ist zu entscheiden, wer es lesen darf.

`show_chart`, `remember`, `forget` und die Check-ins (`get_check_ins`, `save_check_in`, `delete_check_in`) hat nur der Assistent in der App. Ein Check-in ist für den Server ein gewöhnliches `chat`: Vor der Aufgabe steht ein Block „[Check-in: …]“.

`get_calendar` (ab Vertrag 8) hat ebenfalls nur der Assistent. Ein Termin besteht aus Tag, Uhrzeit und Titel, jedes andere Feld (Ort, Teilnehmer, Notiz) lehnt der Server ab. Die App speichert Termine nicht mit dem Gespräch: Beim Weiterführen steht an ihrer Stelle `conflict` mit der Bitte, neu zu lesen. Das Gedächtnis liegt auf dem iPhone, der Server speichert es nicht. Ob etwas gemerkt oder nur vorgeschlagen ist und was privat bleibt, entscheidet die App.

`kind: cards` (ab Vertrag 8) hat genau die Felder `kind`, `contract` und `messages`, mit einer Nachricht aus einem Text: der Kurzfassung als JSON. Sie muss Feld für Feld zu `brief` in `karten.json` passen, weitergeschickt wird sie neu geschrieben. Haiku antwortet nach `answer`, in einem Stück wie bei der Mahlzeit. Die Grenzen in `limits` und jede Zahl prüft die App.

`kind: research` (ab Vertrag 8) hat genau die Felder `kind`, `contract` und `question`. `suggest_research` zeigt im Gespräch nur eine Karte, gesucht wird erst, wenn die Person sie abschickt. An Claude gehen dann nur [research.md](supabase/functions/ai/prompts/research.md) und diese Frage: kein Verlauf, keine Werte, keine Aktionen, kein Gedächtnis.

- Claude sucht höchstens dreimal (`web_search_20250305`). Macht es eine Pause (`pause_turn`), geht es einmal weiter.
- Die Antwort kommt als ein einziges Ereignis `lichtstand` mit `answer`, ohne Fassung. Bis dahin hält alle 10 s ein `: ping` die Verbindung offen.
- Text zählt nur hinter der letzten Suche, Quellen kommen nur aus seinen Zitaten und nur mit `https`. Ohne Quelle bleiben beide Listen leer. Verweist Claude irgendwo auf die 112 oder die TelefonSeelsorge, steht trotzdem `needs_help: true` dabei (nicht bei Mengen wie „112 g“), auch statt eines Fehlers bei Ablehnung, zweiter Pause, Zeitgrenze oder Abriss, und die App zeigt ihren Hilfeblock. Alle Grenzen stehen im Vertrag, was dadurch wegfällt, macht `is_cut` wahr.
- Die Schalter `ai`, `mcp` und `research` stehen nach Migration 0009 immer auf `off`, auch wenn sie vorher an waren. Ist nur `research` aus, kommt 503 `research_off`, bevor etwas gebucht oder gesendet ist.
- Die Reservierung von 0,40 $ deckt drei Suchen und zwei volle Aufrufe, solange die Treffer einer Suche höchstens 16 000 Token lang sind. Diese Länge ist angenommen, die Anleitung nennt keine (Handprüfung 23).

Die Nummern 2 bis 7 waren Zwischenstände und wurden nie ausgeliefert. Der Server kennt nur 1 und 8.

## Testen

Alles läuft in GitHub Actions bei jedem PR ([ci.yml](.github/workflows/ci.yml)). Von Hand, mit Docker, [Deno](https://deno.com) und der [Supabase CLI](https://supabase.com/docs/guides/local-development), nicht auf dem Live-Server:

```bash
deno task pruefen && deno task unit      # ohne Docker. Das erste endet mit „alles grün“ oder „rot: …“
scripts/lokal.sh --wegwerf               # startet den Stapel, ändert config.toml: eigene Kopie des Repos nehmen
deno task integration
deno task browser && deno task seite     # Seite in Chromium. BILDER=<Ordner> legt Bilder aller Zustände ab
deno task gegenprobe                     # nimmt je einen Schutz heraus, der Test muss rot werden
scripts/protokolle.sh                    # keine Codes, Token, Schlüssel oder Inhalte in den Protokollen
```

Kein Test ruft die echte KI auf. Anthropic spielt [tests/nachgestellt/anthropic.ts](tests/nachgestellt/anthropic.ts): Es lehnt ab wie das Original (auch veränderte Denkblöcke) und liefert vorgegebene Ströme und Fehler. Fragen, Antworten und Fehlertexte tragen die Marke `GEHEIM-`, nach der `protokolle.sh` sucht. `tests/functions/buchung` bucht wie der Assistent, ruft aber keine KI. `lokal.sh` kopiert sie dazu, veröffentlicht wird sie nie.

## Betreiben

Secrets der Functions: `ANTHROPIC_API_KEY`, `DATA_KEY` (`openssl rand -base64 32`), `PAGE_ORIGIN` (Ursprung der Seite, ohne Schrägstrich am Ende) und die vier für Apple ([Einrichten](#einrichten)). Wer `DATA_KEY` wechselt, macht alle übertragenen Bereiche unlesbar: danach `delete from areas` und `delete from changes`, die iPhones übertragen neu. `ANTHROPIC_BASE_URL`, `APPLE_BASE_URL`, `AI_TIME_LIMIT_MS` und `AUTH_ISSUER` gibt es nur in den Tests.

Veröffentlicht wird mit `supabase functions deploy --use-api` (CLI 3.8.0, ohne Docker). Am 25.12.2026 gingen so alle fünf Functions, samt der Regeln in `ai/prompts/*.md`. Die [Anleitung](https://supabase.com/docs/guides/functions/limits) sagt dagegen, dass solche Dateien damit nicht mitkommen. Deshalb danach jedes Mal `POST /functions/v1/ai` ohne Token aufrufen: 401 `unauthorized` ist richtig. Kommt 5xx, `ai` mit `--use-docker` neu veröffentlichen. Zur Größe: `ai` und `account` messen je rund 35 MB, die CLI lädt sie mit Brotli komprimiert hoch (rund 3 MB) und nennt diese Größe „script size“ ([deploy.ts](https://github.com/supabase/cli/blob/v3.8.0/apps/cli/src/shared/functions/deploy.ts)). Die Grenze ist 20 MB, ohne `--use-docker` 5 MB.

Immer in dieser Reihenfolge:

1. `supabase db push --remote --yes`, vorher mit `--dry-run`. Ohne `--remote` meint CLI 3.8.0 den lokalen Stapel.
2. Beim ersten Mal `deno run -EN scripts/schalter.ts` ohne Angaben: `ai`, `mcp` und `research` stehen auf `off`. Migration 0009 schaltet alle drei aus. Steht eines auf `on`, erst ausschalten.
3. `supabase functions deploy --use-api`. Erst danach bewusst einschalten, was laufen soll.

Umgekehrt träfen neue Functions auf alte Tabellen: Ohne Migration 0009 prüft zum Beispiel niemand den Schalter `research`, und Suchen würden nicht gebucht.

Drei Fallen am echten Projekt:

- **Nie `supabase config push`.** [config.toml](supabase/config.toml) beschreibt den lokalen Stapel: Der Befehl würde `site_url` auf `127.0.0.1` setzen und den OAuth-Server samt offener Anmeldung einschalten.
- `supabase db push --remote` und `functions deploy` brauchen die Datei aus `signing_keys_path`, die es nur lokal gibt. Beide in einer Wegwerf-Kopie des Repos ausführen, in der diese Zeile fehlt.
- **Nie aus dem Ordner veröffentlichen, in dem die Gegenprobe lief.** Sie baut Schutzstellen vorübergehend aus, nach einem Abbruch kann eine fehlen. Immer eine frische Kopie von `main` nehmen.

Im kostenlosen Tarif kann Supabase ein Projekt nach 7 Tagen mit wenig Aktivität [anhalten](https://supabase.com/docs/guides/deployment/going-into-prod). Dann steht auch der Nachtlauf, und die Löschfristen (7, 30, 90, 180 Tage) halten nicht.

Mit `SUPABASE_URL` und `SUPABASE_SECRET_KEY` in der Umgebung:

```bash
deno run -EN scripts/einladung.ts alle            # Code für eine Person, 14 Tage gültig
deno run -EN scripts/schalter.ts daily_new_accounts 0   # keine neuen Konten ohne Code (Apple), sonst 100 am Tag
deno run -EN scripts/schalter.ts ai off           # KI aus, wirkt bei der nächsten Anfrage
deno run -EN scripts/schalter.ts research on      # Recherche im Netz an, nach Migration 0009 aus wie ai und mcp
deno run -EN scripts/schalter.ts mcp off          # eigene KIs aus: Meldung „macht gerade Pause“, Trennen geht weiter
deno run -EN scripts/schalter.ts mcp_url https://<Projekt>.supabase.co/functions/v1/mcp   # einmal, ohne bekommt keine KI ein Token
deno run -EN scripts/konto-loeschen.ts            # Konten zeigen, mit Kennung löschen
deno run -EN -R=vertrag scripts/live.ts <Projekt>.supabase.co   # nach jedem Veröffentlichen, braucht auch SUPABASE_PUBLISHABLE_KEY
```

Die Seite zum Verbinden ist statisch und braucht kein Framework. `deno run -RW scripts/seite.ts https://<Projekt>.supabase.co <Ordner>` setzt die Adresse des Servers ein, der Ordner wird bei Vercel veröffentlicht. `site_url` in Supabase Auth ist der Ursprung der Seite, der Pfad `/verbinden` steht in [config.toml](supabase/config.toml).

`live.ts` prüft das laufende Projekt mit einem Wegwerf-Konto und erfundenen Werten: welche Anbieter an sind, Anmeldung ohne, mit falschem und mit verbrauchtem Code, `account`, einen Bereich übertragen und löschen, `ai`, die Zeile `research` in `switches`, gesperrte Tabellen und Funktionen, Konto löschen ohne Reste. Danach räumt es auf, auch nach Strg+C und wenn die SSH-Verbindung abreißt. Claude erreicht es nie: Eine gültige Frage stellt es nur, wenn der Schalter `ai` auf `off` steht, sonst nur eine leere, die der Server vor der Reservierung ablehnt. Es verbraucht 4 der 30 Anmeldungen je Stunde und IP. Ein Profil bei Anthropic, das dabei entsteht, löscht der nächste Aufruf von `account`.

### Konto und Code sperren

Im SQL-Editor, beides zusammen, solange es das Konto noch gibt. Mit ihm verschwindet, welchen Code es benutzt hat:

```sql
update public.accounts set blocked = true where user_id = '<Kennung>';
update public.invites set uses_left = 0
where code_hash in (select code_hash from public.redemptions where user_id = '<Kennung>');
```

Dasselbe gilt, wenn du nur die Stufe senkst (`tier = 'ohne_ki'` statt `blocked = true`): Mit einem anderen gültigen Code hebt sich das Konto wieder. Konten aus der Zeit vor Migration 0010 haben in `redemptions` keine Zeile. Bei ihnen geht auch der alte Code noch einmal, solange er Nutzungen hat, und welcher es war, steht nirgends: Dann alle offenen Codes sperren (`update public.invites set uses_left = 0`) und neue ausgeben.

## Am echten Projekt von Hand prüfen

Die CI prüft den lokalen Stapel. Diese Einstellungen liegen im Dashboard und können davon abweichen:

1. Hook „Before User Created“ zeigt auf `intern.check_invite`. Anmeldung ohne Code ergibt 403 `invite_invalid`, nicht 500.
2. Anonyme Anmeldung an, E-Mail, Telefon und alle Anbieter außer Apple aus (prüft `live.ts`), Grenze 30 je Stunde und IP. Bei Apple steht nur die Bundle ID, kein Secret. „Allow manual linking“ ist aus.
3. Freigegebene Schemas: nur `public`. [rechte.sql](scripts/rechte.sql) im SQL-Editor ergibt keine Zeile.
4. Asymmetrischer Signaturschlüssel ist aktiv, die alten Schlüssel `anon` und `service_role` sind abgeschaltet, **und** der alte HS256-Schlüssel ist widerrufen: Bis dahin gelten damit unterschriebene Token weiter ([Anleitung](https://supabase.com/docs/guides/auth/signing-keys)). Beleg: `GET /auth/v1/settings` mit dem alten `anon`-Schlüssel ergibt 401 „Legacy API keys are disabled“. Einmal den Schlüssel wechseln, zwischen Anlegen und Umschalten 20 Minuten warten (die Functions merken sich die Schlüssel 10 Minuten): `GET /account` geht mit einem neuen Token weiter, ohne 401.
5. „Write audit logs to the database“ ist aus ([Anleitung](https://supabase.com/docs/guides/auth/audit-logs)). Danach bringt eine Anmeldung keine neue Zeile in `auth.audit_log_entries`.
6. Realtime: öffentlicher Zugriff aus (wird nicht benutzt). Storage: kein Bucket.
7. `GET /account` mit einem echten App-Token ergibt 200. Damit stimmt auch der Aussteller (`iss`).
8. App mitten in einer Antwort schließen, die Zeile in `requests` steht danach auf `done`. Lokal läuft der Worker auch ohne `waitUntil` weiter, die CI beweist das also nicht.
9. `select * from cron.job` zeigt `nachtlauf`, am Tag danach steht in `cron.job_run_details` ein Erfolg. Der beweist nur, dass der Lauf durchkam: Scheitert ein einzelner Schritt, steht das allein im Postgres-Protokoll. Dort nach `nachtlauf` suchen, erwartet ist keine Zeile.
10. Preise in `intern.prices` (auch `search`, je [Suche](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool)) und `intern.long_prices` gegen die [Preisliste](https://platform.claude.com/docs/en/about-claude/pricing) lesen.

11. Alle Functions lassen sich veröffentlichen, und `ai` findet `chat.md`: Aufruf ohne Token ergibt 401, eine Frage wird beantwortet.
12. In der Claude Console ist eine eigene Monatsgrenze gesetzt. Ihr Fehler hat keinen Code, der Server erkennt ihn am Text der Anleitung ([anthropic.ts](supabase/functions/_shared/anthropic.ts)).
13. Nach dem ersten `GET /account` steht in `accounts.anthropic_profile` eine Kennung. Laut [Anleitung](https://platform.claude.com/docs/en/manage-claude/user-profiles/attribute-requests) braucht das Anlegen einen Zugang über Workload Identity Federation oder OAuth mit `workspace:developer`. Mit einem gewöhnlichen API-Schlüssel bleibt das Feld vielleicht leer: Der Assistent geht dann trotzdem, und Anthropic kann ein Konto nur noch an der zufälligen Kennung in `metadata.user_id` unterscheiden.
14. Mit echtem Schlüssel, nur mit Zustimmung des Betreibers und unter 1 $: 5 Fragen, 1 Foto, 1 Plan. Zeit bis zum ersten Zeichen, längste Antwort, Treffer im Zwischenspeicher und Kosten hier eintragen.
15. OAuth-Server an, Anmeldung neuer Programme (Dynamic Client Registration) an, `site_url` und Pfad `/verbinden` stimmen. Hook „Custom Access Token“ zeigt auf `intern.set_audience`, Schalter `mcp_url` steht.
16. Die Datenbankrolle darf `auth.oauth_authorizations` und `auth.oauth_clients` lesen: Ein Code lässt sich auf der Seite einlösen. Lokal geht es.
17. Ganzer Weg mit dem MCP Inspector, Claude im Web, Claude Code und ChatGPT im Web. ChatGPT öffnet die Anmeldung in einem eigenen Fenster und muss danach selbst „verbunden“ zeigen. Die Adressen zum Zurückspringen in `redirects.ts` stimmen noch.
18. Verbindung in Claude starten, den Link in einem Browser ohne diese Anmeldung zu Ende bringen: Das muss scheitern. Dasselbe mit ChatGPT.
19. Token einer KI an `/auth/v1`: `PUT /user`, `/logout`, `/user/oauth/grants` und `consent` ergeben 403.
20. `POST /connect/claim` mit fremdem `Origin`: Die Antwort trägt `access-control-allow-origin` nur mit unserer Seite. Lokal überschreibt das Gateway die Kopfzeile mit `*`.
21. Die Functions laufen in `eu-central-1` (`x-sb-edge-region` in der Antwort), sonst `forceFunctionRegion=eu-central-1` an die Adresse hängen. Vorsicht: Claude verlangt, dass `resource` genau der eingegebenen Adresse entspricht ([Anleitung](https://claude.com/docs/connectors/building/authentication)). Mit dem Zusatz passen `resource` und `aud` nicht mehr, dann muss auch `mcp_url` dazu passen, und der ganze Weg ist neu zu prüfen.
22. Mit Claude und ChatGPT je eine Änderung mit Schreibrecht: Sie meldet „wartet auf das iPhone“ und behauptet nicht, es sei erledigt. Nach dem Entzug des Rechts verschwinden die Werkzeuge, spätestens in einem neuen Gespräch.
23. Bevor `research` auf `on` geht: In der Claude Console ist die Websuche erlaubt, sonst antwortet Anthropic mit 400 und die App bekommt `unavailable`. Danach mit Zustimmung des Betreibers drei Recherchen: In `requests` steht `searches` wie in der Console, und `input`, `cache_write` und `cache_read` bleiben zusammen unter 150 000.
24. Mit Apple anmelden, ohne Code: `GET /account` nennt `needs_invite` und `apple` wahr. Im SQL-Editor ergibt `select email, raw_user_meta_data from auth.users` keine Adresse und nur `{"invite": null}`, `select identity_data from auth.identities` nur `sub`. Danach einen Code einlösen.
25. Ein anonymes Konto mit Apple verknüpfen: Kennung und Stufe bleiben. Die [Anleitung](https://supabase.com/docs/guides/auth/auth-identity-linking) nennt „Allow manual linking“ als Voraussetzung, im Quelltext von Supabase Auth (2.200 und 2.201) hängt dieser Weg nicht daran. Kommt `manual_linking_disabled`, muss es an. Damit öffnen sich zwei Wege mit dem Token der App: einen weiteren Anbieter über den Browser verknüpfen, was ohne eingeschalteten Anbieter nicht geht, und eine Verknüpfung lösen, wenn eine zweite da ist.
26. Konto mit Apple löschen: Die Antwort ist `{"apple_revoked": true}`, und auf dem iPhone fehlt die App unter Einstellungen, Name, „Mit Apple anmelden“.

Bekannt und ohne Folgen: Ein App-Token kann `PUT /auth/v1/user` aufrufen. Metadaten, E-Mail und Telefon streicht dabei ein Trigger auf `auth.users` und `auth.identities`, ein neues Konto entsteht nicht. Nicht erfasst ist `auth.one_time_tokens.relates_to`: Trägt jemand auf diesem Weg selbst eine Adresse ein, kann sie dort stehen, bis das Konto gelöscht ist. Beim Anmelden mit Apple entsteht dort nichts. Der Server liest diese Felder nie, dabei muss es bleiben.

## Was noch fehlt

`search_exercises` sucht einfacher als die App: ohne Zweitnamen, Tippfehler und eigene Übungen. Veröffentlichen per GitHub Action aus `main` fehlt noch, bisher geschieht es von Hand. Apple meldet auf Wunsch, wenn jemand die Anmeldung in den Einstellungen widerruft oder sein Apple-Konto löscht (Server-to-Server Notifications): Das empfängt der Server nicht, solche Konten gehen nach 180 Tagen.
