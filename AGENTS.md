# Arbeitsregeln

- Kommentare und Doku deutsch und knapp, Bezeichner englisch.
- Nie direkt auf `main` arbeiten, gemergt wird nur auf Ansage des Nutzers.
- Stapel, Docker und Tests laufen in der CI, nie auf dem Live-Server.
- Sperren in SQL immer in der Reihenfolge `accounts`, `requests`, `spend`.
- Eine gemergte Migration wird nicht mehr geändert, sondern durch eine neue ergänzt.

| Regel | erzwungen durch |
|---|---|
| Ohne gültigen Einladungscode kein Konto, auch ohne Hook | `anmelden_test.ts`, Gegenprobe |
| Tabellen und Funktionen in `public` sind nur für `service_role` offen, neue eingeschlossen | `schnittstelle_test.ts` (Schleife), `scripts/rechte.sql`, Gegenprobe |
| Jede neue Tabelle: RLS an, keine Policy, Recht für `service_role` in derselben Migration | `scripts/pruefe.sh`, `scripts/rechte.sql` |
| Vor jedem Aufruf der KI `beginRequest`, danach `finishRequest` in `EdgeRuntime.waitUntil` | `ausgaben_test.ts`, `ki_test.ts`, Gegenprobe. Fehlt nur `waitUntil`, bleibt der Test lokal grün: Durchsicht |
| Am Verlauf der App ändert der Server nichts | `ki_test.ts` („Drei Werkzeugrunden“), Gegenprobe |
| Regeln oder Ton geändert: `PROMPT_NUMBER` erhöhen | Prüfsumme in `unit/ki_test.ts` |
| `vertrag/` nur mit `deno task vertrag` ändern | `deno task vertrag --pruefen` in der CI |
| Ein Werkzeugergebnis hat genau die Form, die der Vertrag für diese Aktion nennt (`result`), oder ist die Meldung `failure`. JSON vor der ersten Frage (eigener Block oder eine Zeile) hat die Form von `get_overview`. Zyklus, Laborwerte, Blutzucker und Blutdruck haben dort kein Feld, `illness` und `pain` sperrt `readable_by`. Nicht durchsucht werden freie Namen und Texte, die Frage selbst und `input` früherer Aufrufe; bei Übungen zählt nur die Form der Kennung | `results.ts`, `unit/ki_test.ts`, `ki_test.ts`, Gegenprobe |
| Notfallnummern 112 und 0800 111 0 111 stehen in `chat.md` | `unit/ki_test.ts`, Gegenprobe |
| Preise, Reservierungen und Grenzen stehen nur in SQL | `scripts/pruefe.sh` für den Umfang, sonst Durchsicht |
| Umfang nur über `accountState()` | `scripts/pruefe.sh` |
| Protokoll nur über `log()`, Fehler nur als `ApiError` mit festem Code | `scripts/pruefe.sh`, Typen in `log.ts`, `log_test.ts`. Text von Anthropic (`apiMessage`) nur in `anthropic.ts` |
| Keine Codes, Token, Schlüssel, Fragen, Antworten oder fremden Fehlertexte in Protokollen. Neue Tests markieren Inhalte mit `GEHEIM-` | `scripts/protokolle.sh` |
| 401 nur bei schlechtem oder abgelaufenem Token oder fehlendem Konto, nie bei einer Störung oder nach einem Schlüsselwechsel | `auth_test.ts` |
| Hat die KI noch keine Eingabe gemeldet: `usageAfterAbort(null, …)`, nie Nullen einsetzen | Typ, `quota_test.ts`, Gegenprobe. Dass niemand Nullen übergibt: Durchsicht |
| Keine Schlüssel und keine Adresse eines echten Projekts im Repo | `scripts/pruefe.sh` |
| Test-Functions werden nie veröffentlicht | `scripts/pruefe.sh`, `.gitignore` |
| Gleiche feste Fassungen in jeder `deno.json`, Actions nur mit festem Commit | `scripts/pruefe.sh`, `deno.lock` |
| Ein Test für einen Schutz wird ohne ihn rot | `deno task gegenprobe`, neuen Schutz dort eintragen |
