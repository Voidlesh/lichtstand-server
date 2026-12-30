# Arbeitsregeln

- Kommentare und Doku deutsch und knapp, Bezeichner englisch.
- Nie direkt auf `main` arbeiten, gemergt wird nur auf Ansage des Nutzers.
- Stapel, Docker und Tests laufen in der CI, nie auf dem Live-Server.
- Sperren in SQL immer in der Reihenfolge `accounts`, dann `invites` oder `requests`, `spend` oder `pairings`, `connections`, `changes`.
- Eine gemergte Migration wird nicht mehr geändert, sondern durch eine neue ergänzt.

| Regel | erzwungen durch |
|---|---|
| Ohne gültigen Einladungscode kein anonymes Konto, auch ohne Hook | `anmelden_test.ts`, Gegenprobe |
| Ein Konto ohne Code gibt es nur mit Apple und nur ohne KI. Als Beleg gilt allein `raw_app_meta_data`, nie etwas aus `user_metadata` | `intern.is_apple`, `apple_test.ts` („Apple nur behauptet“, „Ohne Code sagt die KI“), Gegenprobe |
| Von Apple wird nur `sub` gespeichert, nie eine E-Mail. Sonst hängt Supabase Auth ein Konto an ein fremdes mit derselben Adresse | Trigger `strip_user` und `strip_identity`, `apple_test.ts`, Gegenprobe |
| Ein Code zählt je Konto einmal, zieht nie zu viel ab und senkt nie eine Stufe. Raten ist begrenzt | `intern.redeem_invite`, `apple_test.ts` (auch gleichzeitig), Gegenprobe |
| „Widerrufen“ heißt es beim Löschen nur nach der Bestätigung von Apple, gelöscht wird immer | `apple.ts`, `unit/apple_test.ts`, `apple_test.ts`, Gegenprobe |
| Neue Stufe: `rank` sagt, welche die bessere ist | Spalte ohne Vorgabe |
| Tabellen und Funktionen in `public` sind nur für `service_role` offen, neue eingeschlossen | `schnittstelle_test.ts` (Schleife), `scripts/rechte.sql`, Gegenprobe |
| Jede neue Tabelle: RLS an, keine Policy, Recht für `service_role` in derselben Migration | `scripts/pruefe.sh`, `scripts/rechte.sql` |
| Vor jedem Aufruf der KI `beginRequest`, danach `finishRequest` in `EdgeRuntime.waitUntil` | `ausgaben_test.ts`, `ki_test.ts`, Gegenprobe. Fehlt nur `waitUntil`, bleibt der Test lokal grün: Durchsicht |
| Am Verlauf der App ändert der Server nichts | `ki_test.ts` („Drei Werkzeugrunden“), Gegenprobe |
| Regeln oder Ton geändert: `PROMPT_NUMBER` erhöhen | Prüfsumme in `unit/ki_test.ts` |
| `vertrag/` nur mit `deno task vertrag` ändern, Inhalt gleich wie am Commit in `vertrag/STAND` | `deno task stand` in der CI |
| Antworten, wie die App sie baut, gehen durch die Prüfung | `unit/ki_test.ts` („App: …“), Gegenprobe |
| Grenzen für Änderungen stehen nur im Vertrag (`variants`, `journal_tags[].value`, `limits`), nie als Zahl im Code | `unit/aendern_test.ts` („Grenzen: …“), Gegenprobe |
| Was das iPhone sicher ablehnt, lehnt schon der Server ab, mit denselben Regeln wie `PlanBuilder` und `ActionEngine` der App | `possible.ts`, `unit/aendern_test.ts` („Pläne: …“, „Übungen: …“), Gegenprobe |
| Nach drei abgelehnten Rücknahmen derselben Änderung ist Schluss | `add_change`, `aendern_test.ts`, Gegenprobe |
| Ein Werkzeugergebnis hat genau die Form, die der Vertrag für diese Aktion nennt (`result`), oder ist die Meldung `failure`. Es zählt jede gehaltene Fassung, weil der Verlauf älter sein kann als die App. Jedes JSON-Objekt vor der ersten Frage hat die Form von `get_overview`, egal was daneben steht. Zyklus, Laborwerte, Blutzucker und Blutdruck haben dort kein Feld, `illness` und `pain` sperrt `readable_by`; gesperrt ist, was irgendeine gehaltene Fassung sperrt. Nicht durchsucht werden freie Namen und Texte, die Frage selbst und `input` früherer Aufrufe; bei Übungen zählt nur die Form der Kennung | `results.ts`, `unit/ki_test.ts`, `ki_test.ts`, Gegenprobe |
| Karten: Die Kurzfassung hat genau die Form `brief` aus dem Vertrag, sonst 400. An die KI geht das geprüfte JSON neu geschrieben. Jede Zahl steht darin, höchstens gerundet oder als „X Std. Y Min.“, sonst wird nichts ausgerechnet. Erlaubt ist nie mehr, als `CardCheck` der App durchlässt. Keine Diagnosen | `question.ts`, `results.ts`, `cards.md`, `unit/ki_test.ts` („Karten: …“), Gegenprobe. Zahlen in der Antwort prüft die App |
| Recherche: An Claude gehen nur `research.md` und die Frage, nie Verlauf, Werte, Aktionen oder Gedächtnis. Text nur hinter der letzten Suche, Quellen nur aus Zitaten und nur `https`, Grenzen nur aus dem Vertrag. Ein Verweis auf 112 oder TelefonSeelsorge geht nie verloren, auch nicht bei Ablehnung, Zeitgrenze oder Abriss (`needs_help`) | `question.ts`, `answer.ts`, `research.ts`, `unit/recherche_test.ts`, Gegenprobe |
| Jede Suche wird gebucht. Fehlt nur ihre Zahl, zählen drei. Fehlen auch die Token, bleibt die Reservierung stehen. Mehr Suchen, längere Antworten oder mehr Aufrufe nur, wenn die Reservierung noch reicht | `bill.ts`, `finish_request`, `unit/recherche_test.ts` („Nach der Migration aus, …“), `ausgaben_test.ts`, Gegenprobe |
| Termine: nur Tag, Uhrzeit und Titel, nur für den Assistenten in der App. Titel sind Daten, aus ihnen wird nichts eingetragen | Vertrag (`channels`, `result`), `chat.md`, `unit/ki_test.ts` („Kalender: …“), Gegenprobe. Dass danach jede Änderung ein Vorschlag ist, regelt die App |
| Merken: nie Laborwerte, Zyklus, Blutzucker, Blutdruck oder Weckzeiten, Vorgeschlagenes ist nicht gemerkt. Diagramm und Gedächtnis gibt es nicht für die eigene KI | Regeln in `chat.md`, Vertrag (`channels`), `unit/ki_test.ts`, `unit/aendern_test.ts`, Gegenprobe. Private Zeilen lehnt die App ab |
| Notfallnummern 112 und 0800 111 0 111 stehen in `chat.md`, Vergiftung zählt dort als Notfall. Neue Abschnitte kommen hinter „Gesundheit“ | `unit/ki_test.ts`, Gegenprobe |
| Bereiche für die eigene KI haben genau die Form aus `vertrag/bereiche.ts`, sonst 400. Erlaubnisliste, nie eine Verbotsliste | `schema.ts`, `sync_test.ts`, `unit/lesen_test.ts`, Gegenprobe |
| Übertragene Werte liegen nur über `seal()` in der Datenbank | `sync_test.ts`, Gegenprobe. Neue Spalten: Durchsicht |
| Verbinden nur mit Code, Zahl und Zustimmung auf dem iPhone. Jede Zeile der Angriffstabelle in der README ist ein Test | `verbinden_test.ts` („Angriff: …“), Gegenprobe |
| Eine KI liest nur mit gültiger Verbindung und nur ihre Bereiche, beides wird bei jedem Aufruf neu gelesen | `requireConnection`, `mcp_test.ts`, Gegenprobe |
| Trennen, Verkleinern und Löschen gehen auch gesperrt und mit ausgeschaltetem Schalter | `verbinden_test.ts`, `sync_test.ts`, Gegenprobe |
| Bereiche speichert nur `save_area`, mit derselben Kontosperre wie `stop_sharing`. Es verlangt die aktuelle Freigabe-Nummer, jedes Beenden erhöht sie | `sync_test.ts`, Gegenprobe |
| Ändern nur mit Schreibrecht für den Bereich, geprüft in der Werkzeugliste und noch einmal in SQL | `aendern_test.ts`, `unit/aendern_test.ts`, Gegenprobe |
| Zustände einer Änderung laufen nur vorwärts, „ausgeführt“ sagt nur das iPhone | `report_change`, `aendern_test.ts`, Gegenprobe |
| Endet ein Recht, verwirft ein Trigger auf `connections` Wartendes. Wer Änderungen anlegt, gibt `rights_number` vom Beginn mit | `aendern_test.ts` (jeder Weg, auch gleichzeitig), Gegenprobe |
| `connections` ändern nur SQL-Funktionen, die zuerst `accounts` sperren | kein `update`-Recht für `service_role`, `aendern_test.ts` (gleichzeitig), Gegenprobe |
| Fehler an die KI nennen Stelle und Erwartung, nie den gesendeten Wert oder Feldnamen | `mismatch.ts`, `possible.ts`, `unit/aendern_test.ts`, Gegenprobe |
| Alkohol und Rauchen stehen in `body` nur mit lesbarem Journal: Erlaubnisliste `MARKERS` | `unit/aendern_test.ts`, `aendern_test.ts`, Gegenprobe |
| Eine verbundene KI sieht von einem Werkzeug nur die Felder, die `toolOf` nennt. `assistant_note` und neue Felder im Vertrag gehen nie von selbst hinaus | `mcp.ts`, `unit/aendern_test.ts` („Beschreibungen: …“), `aendern_test.ts`, Gegenprobe |
| Ob die Person vor einer Änderung gefragt wird, weiß nur das iPhone. Der Hinweis zu Wartendem hat deshalb für alle Aktionen denselben festen Wortlaut. In den Beschreibungen für die eigene KI steht „bestätigt“ nur bei `log_meal`. Andere Umschreibungen findet der Test nicht | `changes.ts`, `unit/aendern_test.ts` („Wartet: …“, „Beschreibungen: …“), Gegenprobe |
| Was das iPhone beim Übertragen weggelassen hat, gilt nie als nicht gemessen oder nicht eingetragen (`is_shortened`) | `filter.ts`, `unit/lesen_test.ts`, `sync_test.ts`, Gegenprobe |
| Hinweise an die KI schreibt der Server, `guide` der App kommt nie durch | `unit/lesen_test.ts`, `sync_test.ts`, Gegenprobe |
| `/verbinden` behält `Cross-Origin-Opener-Policy: unsafe-none`, sonst erfährt ChatGPT nichts von der Verbindung | `tests/seite` („Als Popup“), Gegenprobe |
| Seite und Server erlauben dieselben Adressen | `unit/seite_test.ts` |
| Seite: nichts von außen, strenge Kopfzeilen, Kontrast mindestens 4,5 zu 1, 390 und 1280 Pixel, nur Tastatur | `unit/seite_test.ts`, `tests/seite` |
| Nirgends behaupten, nur Nutzer und KI könnten die Werte lesen | `scripts/pruefe.sh` |
| Preise, Reservierungen und Grenzen stehen nur in SQL | `scripts/pruefe.sh` für den Umfang, sonst Durchsicht |
| Umfang nur über `accountState()` | `scripts/pruefe.sh` |
| Protokoll nur über `log()`, Fehler nur als `ApiError` mit festem Code | `scripts/pruefe.sh`, Typen in `log.ts`, `log_test.ts`. Text von Anthropic (`apiMessage`) nur in `anthropic.ts` |
| Keine Codes, Token, Schlüssel, Fragen, Antworten oder fremden Fehlertexte in Protokollen. Neue Tests markieren Inhalte mit `GEHEIM-` | `scripts/protokolle.sh` |
| 401 nur bei schlechtem oder abgelaufenem Token oder fehlendem Konto, nie bei einer Störung oder nach einem Schlüsselwechsel | `auth_test.ts` |
| Hat die KI noch keine Eingabe gemeldet: `usageAfterAbort(null, …)`, nie Nullen einsetzen | Typ, `quota_test.ts`, Gegenprobe. Dass niemand Nullen übergibt: Durchsicht |
| Keine Schlüssel und keine Adresse eines echten Projekts im Repo | `scripts/pruefe.sh` |
| Test-Functions werden nie veröffentlicht | `scripts/pruefe.sh`, `.gitignore` |
| Gleiche feste Fassungen in jeder `deno.json`, Actions nur mit festem Commit | `scripts/pruefe.sh`, `deno.lock` |
| Format, Lint, Typen und Regeln gelten nur als grün, wenn `deno task pruefen` mit „alles grün“ endet. Einzelne Befehle zählen nicht | `scripts/pruefen.sh`, derselbe Befehl in der CI |
| Ein Test für einen Schutz wird ohne ihn rot | `deno task gegenprobe`, neuen Schutz dort eintragen |
