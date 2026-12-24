// Nimmt je einen Schutz heraus und verlangt, dass der zugehörige Test rot wird. Danach kommt der Schutz zurück.
import { print } from "../scripts/_werkzeug.ts";
import { callFunction, sql, until } from "./integration/_hilfe.ts";

interface Probe {
  guard: string;
  /** Ohne Ordner liegt der Test in tests/integration. */
  file: string;
  test: string;
  remove: () => Promise<unknown>;
  restore: () => Promise<unknown>;
}

/** Ändert eine SQL-Funktion, jede Stelle muss genau einmal vorkommen. */
function edit(name: string, ...changes: [from: string, to: string][]): Pick<Probe, "remove" | "restore"> {
  let source = "";
  return {
    remove: async () => {
      const [row] = await sql`select pg_get_functiondef(${name}::regprocedure) as source`;
      source = row!.source;
      let changed = source;
      for (const [from, to] of changes) {
        if (source.split(from).length !== 2) throw new Error(`Stelle nicht eindeutig in ${name}: ${from}`);
        changed = changed.replace(from, to);
      }
      await sql.unsafe(changed);
    },
    restore: () => sql.unsafe(source),
  };
}

function statements(remove: string, restore: string): Pick<Probe, "remove" | "restore"> {
  return { remove: () => sql.unsafe(remove), restore: () => sql.unsafe(restore) };
}

const run = async (command: string, ...args: string[]) => {
  const { success, stdout } = await new Deno.Command(command, { args, stderr: "inherit" }).output();
  if (!success) throw new Error(`${command} ${args[0]} gescheitert`);
  return new TextDecoder().decode(stdout).trim();
};

/** Ändert eine Datei der Functions. Ohne Neustart liefe der alte Worker weiter, Unit-Tests brauchen ihn nicht. */
function editFile(
  name: string,
  from: string,
  to: string,
  { restart = true } = {},
): Pick<Probe, "remove" | "restore"> {
  const path = new URL(`../supabase/functions/${name}`, import.meta.url);
  const source = Deno.readTextFileSync(path);
  if (source.split(from).length !== 2) throw new Error(`Stelle nicht eindeutig in ${name}: ${from}`);
  const write = async (text: string) => {
    await Deno.writeTextFile(path, text);
    if (!restart) return;
    await run("docker", "restart", await run("docker", "ps", "-qf", "name=supabase_edge_runtime_"));
    await until("Functions antworten wieder", async () => {
      const response = await callFunction("account", null).catch(() => null);
      await response?.body?.cancel();
      return response?.status === 401;
    }, 30);
  };
  return { remove: () => write(source.replace(from, to)), restore: () => write(source) };
}

const BEGIN = "intern.begin_request(uuid, text, text, integer, timestamptz)";
const FINISH = "public.finish_request(uuid, jsonb)";

const probes: Probe[] = [
  {
    guard: "Hook lehnt schlechte Codes ab",
    file: "anmelden",
    test: "Schlechter Code",
    ...edit("intern.check_invite(jsonb)", [
      '{"error": {"http_code": 403, "message": "invite_invalid"}}',
      "{}",
    ]),
  },
  {
    guard: "Trigger wirft ohne gültigen Code",
    file: "anmelden",
    test: "Hook aus",
    ...edit("intern.create_account()", ["raise exception 'invite_invalid'", "return null"]),
  },
  {
    guard: "Trigger gilt auch für die Admin-Schnittstelle",
    file: "anmelden",
    test: "Admin-Schnittstelle",
    ...edit("intern.create_account()", ["raise exception 'invite_invalid'", "return null"]),
  },
  {
    guard: "Funktionen sind nicht für authenticated freigegeben",
    file: "schnittstelle",
    test: "Jede Funktion in public",
    ...statements(
      "grant execute on function public.begin_request(uuid, text, text, int) to authenticated",
      "revoke execute on function public.begin_request(uuid, text, text, int) from authenticated",
    ),
  },
  {
    guard: "Tabellen sind nicht für anon freigegeben",
    file: "schnittstelle",
    test: "Jede Tabelle in public",
    ...statements("grant select on public.spend to anon", "revoke select on public.spend from anon"),
  },
  {
    guard: "Sperre auf der Tageszeile bei gleichzeitigen Anfragen",
    file: "ausgaben",
    test: "Zwei Konten gleichzeitig",
    ...edit(BEGIN, ["where day = v_day for update;", "where day = v_day; perform pg_sleep(0.02);"]),
  },
  {
    guard: "finish_request bucht nur einmal",
    file: "ausgaben",
    test: "finish_request mehrfach",
    ...edit(FINISH, ["or v_request.state = 'done'", ""]),
  },
  {
    guard: "Verspäteter Abschluss bucht nie nach unten",
    file: "ausgaben",
    test: "Abschluss nach dem Zwangsschließen",
    ...edit(FINISH, ["greatest(v_cost, v_request.cost_microusd)", "v_cost"]),
  },
  {
    guard: "Zwangsschließen lässt den Abschluss nach oben offen",
    file: "ausgaben",
    test: "Abschluss nach dem Zwangsschließen",
    ...edit(FINISH, ["or v_request.state = 'done'", "or v_request.state <> 'open'"]),
  },
  {
    guard: "Höherer Preis bei langer Eingabe, Cache zählt mit",
    file: "ausgaben",
    test: "Preise gegen von Hand",
    ...edit(FINISH, [
      "v_input::bigint + v_cache_write + v_cache_read > above_input",
      "v_input > above_input",
    ]),
  },
  {
    guard: "Fehlende Tageszeile fällt auf",
    file: "ausgaben",
    test: "Tageszeile fehlt",
    ...edit(FINISH, ["raise exception 'spend_missing'", "null"]),
  },
  {
    guard: "Kostenzeilen überleben das Löschen des Kontos",
    file: "ausgaben",
    test: "Konto während des Stroms gelöscht",
    ...statements(
      `alter table public.requests drop constraint requests_user_id_fkey,
         add constraint requests_user_id_fkey foreign key (user_id) references public.accounts on delete cascade`,
      `alter table public.requests drop constraint requests_user_id_fkey,
         add constraint requests_user_id_fkey foreign key (user_id) references public.accounts on delete set null`,
    ),
  },
  {
    guard: "Tote Anfragen behalten ihre Reservierung",
    file: "ausgaben",
    test: "Worker stirbt",
    ...edit(BEGIN, ["set state = 'expired'", "set state = 'expired', cost_microusd = 0"]),
  },
  {
    guard: "Tote Anfragen werden nach 3 Minuten geschlossen",
    file: "ausgaben",
    test: "Worker stirbt",
    ...edit(BEGIN, ["and at < p_now - interval '3 minutes'", "and false"]),
  },
  {
    guard: "Sperre auf dem Konto bei gleichzeitigen Anfragen",
    file: "kontingent",
    test: "10 gleichzeitige Anfragen",
    // Die Pause zwischen Zählen und Buchen macht das Rennen sicher statt zufällig.
    ...edit(
      BEGIN,
      ["where user_id = p_user for update;", "where user_id = p_user;"],
      ["  if p_images > 0 and", "  perform pg_sleep(0.5);\n  if p_images > 0 and"],
    ),
  },
  {
    guard: "Sperre auf dem Konto beim Löschen",
    file: "ausgaben",
    test: "Löschen gleichzeitig",
    ...edit(BEGIN, [
      "where user_id = p_user for update;",
      "where user_id = p_user; if found then perform pg_sleep(0.2); end if;",
    ]),
  },
  {
    guard: "Unbrauchbare Fotozahl wird abgelehnt",
    file: "kontingent",
    test: "Unbrauchbare Fotozahl",
    ...edit(BEGIN, ["p_images is null or p_images < 0", "false"]),
  },
  {
    guard: "Fotogrenze rechnet ohne Überlauf",
    file: "kontingent",
    test: "Unbrauchbare Fotozahl",
    ...edit(BEGIN, ["::bigint + p_images", " + p_images"]),
  },
  {
    guard: "Abbruch bucht die Höchstlänge der Ausgabe",
    file: "ausgaben",
    test: "App legt mitten im Strom auf",
    ...editFile("_shared/quota.ts", "output: maxOutput", "output: 0"),
  },
  {
    guard: "Ohne gemeldete Eingabe wird nicht abgeschlossen",
    file: "ausgaben",
    test: "App legt auf, bevor",
    ...editFile(
      "_shared/quota.ts",
      "return reported && {",
      "return { input: 0, cache_write: 0, cache_read: 0,",
    ),
  },
  {
    guard: "Nachtlauf fängt Fehler je Schritt ab",
    file: "kontingent",
    test: "Nachtlauf: Ein gescheiterter Schritt",
    ...edit("intern.nightly(timestamptz)", [
      "raise warning 'nachtlauf accounts %', sqlstate;",
      "return;",
    ]),
  },
  {
    guard: "Erst reservieren, dann aufrufen",
    file: "ki",
    test: "Zwei Konten gleichzeitig",
    ...editFile(
      "ai/ai.ts",
      "await beginRequest(admin, userId, kind, model, newImages)",
      "(void [beginRequest, kind, model, newImages], crypto.randomUUID())",
    ),
  },
  {
    guard: "Länge zählt in Bytes, nicht in Zeichen",
    file: "ki",
    test: "Zu viele Token",
    ...editFile(
      "ai/question.ts",
      "new TextEncoder().encode(JSON.stringify(messages)).length",
      "JSON.stringify(messages).length",
    ),
  },
  {
    guard: "Zu langes wird abgelehnt",
    file: "ki",
    test: "Zu viele Token",
    ...editFile("ai/answer.ts", "if (input_tokens > maxInput)", "if (input_tokens < 0 * maxInput)"),
  },
  {
    guard: "Fehler von Anthropic kosten nichts",
    file: "ki",
    test: "Fehler vor dem Strom",
    ...editFile("ai/answer.ts", "if (wasRefusedByApi(caught)) call.refused();", ""),
  },
  {
    guard: "Eigene Monatsgrenze der Console wird erkannt",
    file: "ki",
    test: "Fehler vor dem Strom",
    ...editFile("_shared/anthropic.ts", "(workspace )?API", "API"),
  },
  {
    guard: "Abgebrochene Aufrufe kosten",
    file: "ki",
    test: "App legt auf",
    ...editFile("ai/bill.ts", "if (this.#refused)", "if (this.#refused || this.#output === null)"),
  },
  {
    guard: "Kein fremder Fehlertext im Strom",
    file: "ki",
    test: "Strom bricht mittendrin ab",
    ...editFile(
      "ai/answer.ts",
      'data: JSON.stringify({ type: "error", error: { type, message: type } })',
      "data",
    ),
  },
  {
    guard: "Abgerissener Strom gilt nicht als fertig",
    file: "ki",
    test: "Strom bricht mittendrin ab",
    ...editFile("ai/answer.ts", "if (!complete)", "if (!complete && end !== end)"),
  },
  {
    guard: "Zeitgrenze",
    file: "ki",
    test: "Zeitgrenze",
    // Ganz ohne Grenze hinge der Test.
    ...editFile("ai/answer.ts", "this.#timedOut = true;", ""),
  },
  {
    guard: "Mahlzeit: einmal still wiederholen",
    file: "ki",
    test: "Mahlzeit passt nicht",
    ...editFile("ai/answer.ts", 'if (end === "schema_enforcement_failed") continue;', ""),
  },
  {
    guard: "Beide Aufrufe der Mahlzeit werden gebucht",
    file: "ki",
    test: "Mahlzeit passt nicht",
    ...editFile("ai/answer.ts", "total(this.#calls)", "total(this.#calls.slice(-1))"),
  },
  {
    guard: "Verlauf geht unverändert durch",
    file: "ki",
    test: "Drei Werkzeugrunden",
    ...editFile(
      "ai/question.ts",
      "messages: messages as Anthropic.MessageParam[],",
      'messages: JSON.parse(JSON.stringify(messages).normalize("NFKC")) as Anthropic.MessageParam[],',
    ),
  },
  {
    guard: "Unbekannte Felder in Ergebnissen werden abgelehnt",
    file: "ki",
    test: "Unerlaubtes wird",
    ...editFile(
      "ai/results.ts",
      "Object.hasOwn(properties, name) && fits",
      "!Object.hasOwn(properties, name) || fits",
    ),
  },
  {
    guard: "Kennungen haben die Form des Vertrags",
    file: "unit/ki",
    test: "Kennungen: nur",
    ...editFile("ai/results.ts", 'new RegExp(schema.pattern, "u").test(value) && ', "", { restart: false }),
  },
  {
    guard: "illness und pain gehen nicht an den Assistenten",
    file: "unit/ki",
    test: "Kennungen: nur",
    ...editFile("ai/results.ts", " && !hidden.has(value)", "", { restart: false }),
  },
  {
    guard: "Unbekannte Auswahl wird abgelehnt",
    file: "unit/ki",
    test: "Misslungene Aktion",
    ...editFile("ai/results.ts", "if (schema.enum && !schema.enum.includes(value)) return false;", "", {
      restart: false,
    }),
  },
  {
    guard: "Meldung einer misslungenen Aktion geht durch",
    file: "unit/ki",
    test: "Misslungene Aktion",
    ...editFile("ai/results.ts", ", contract.aktionen.failure as unknown as Schema", "", { restart: false }),
  },
  {
    guard: "Länge freier Texte zählt in Codepunkten",
    file: "unit/ki",
    test: "Eigene Namen",
    ...editFile("ai/results.ts", "[...value].length", "value.length", { restart: false }),
  },
  {
    guard: "Jede Aktion hat ihre eigene Form",
    file: "unit/ki",
    test: "Ergebnisse, die der Vertrag",
    ...editFile("ai/results.ts", "id === action", 'id === "get_sleep"', { restart: false }),
  },
  {
    guard: "Ergebnis braucht seinen Aufruf",
    file: "unit/ki",
    test: "Ergebnisse, die der Vertrag",
    ...editFile(
      "ai/question.ts",
      "calls.get(block.tool_use_id) ?? reject()",
      'calls.get(block.tool_use_id) ?? "get_sleep"',
      { restart: false },
    ),
  },
  {
    guard: "Übersicht vor der ersten Frage wird geprüft",
    file: "ki",
    test: "Unerlaubtes wird",
    ...editFile("ai/question.ts", "checkContext(messages[0] as Json, contract);", ""),
  },
  {
    guard: "Die eigene Frage bleibt frei",
    file: "unit/ki",
    test: "Übersicht vor der ersten Frage",
    ...editFile("ai/question.ts", "texts.slice(0, -1).every", "texts.every", { restart: false }),
  },
  {
    guard: "Vom Foto wird nur der Kopf dekodiert",
    file: "unit/ki",
    test: "Foto: Maße",
    ...editFile("ai/photo.ts", "Math.ceil((at + count) / 3) * 4", "undefined", { restart: false }),
  },
  {
    guard: "Nach 504 bleibt die Reservierung",
    file: "ki",
    test: "Fünf Störungen",
    ...editFile(
      "_shared/anthropic.ts",
      "return caught.status <= 500 || caught.status === 529;",
      "return true;",
    ),
  },
  {
    guard: "Nach dem Auflegen auf die ersten Zahlen warten",
    file: "ki",
    test: "App legt auf",
    ...editFile("ai/answer.ts", "if (this.#calls.at(-1)?.hasInput) this.#stop", "if (true) this.#stop"),
  },
  {
    guard: "Leeres Guthaben wird erkannt",
    file: "ki",
    test: "Fehler vor dem Strom",
    ...editFile("_shared/anthropic.ts", 'if (status === 402 || type === "billing_error")', "if (false)"),
  },
  {
    guard: "Unbekanntes Profil hält die Anfrage nicht auf",
    file: "ki",
    test: "Unbekanntes Profil",
    ...editFile("ai/answer.ts", "if (!profile || !isUnexplained400(caught)) throw caught;", "throw caught;"),
  },
  {
    guard: "Ein vorhandenes Profil wird nie umgangen",
    file: "ki",
    test: "Unbekanntes Profil",
    ...editFile("_shared/profile.ts", "    return false;\n  } catch", "  } catch"),
  },
  {
    guard: "Nur Werkzeuge aus dem Vertrag",
    file: "ki",
    test: "Unerlaubtes wird",
    ...editFile("ai/question.ts", "if (!tools.has(text(block.name))) reject();", ""),
  },
  {
    guard: "Höchstens 3 Bilder",
    file: "ki",
    test: "Unerlaubtes wird",
    ...editFile("ai/question.ts", "MAX_IMAGES = 3", "MAX_IMAGES = 4"),
  },
  {
    guard: "Nur Bilder seit der letzten Antwort zählen",
    file: "ki",
    test: "Ein altes Bild",
    ...editFile("ai/question.ts", "message > lastAnswer", "message > lastAnswer - 9"),
  },
  {
    guard: "Neue Fassung im laufenden Gespräch fällt auf",
    file: "ki",
    test: "Fassung: alt",
    ...editFile("ai/question.ts", "if (body.revision !== revision)", 'if (body.revision === "")'),
  },
  {
    guard: "Störungen brauchen die Woche nicht auf",
    file: "ki",
    test: "Fünf Störungen",
    ...editFile("_shared/anthropic.ts", "caught.status <= 500", "caught.status < 500"),
  },
  {
    guard: "Anthropic bekommt nicht die Kennung des Kontos",
    file: "ki",
    test: "metadata.user_id",
    ...editFile("_shared/profile.ts", "pseudonym: row.anthropic_pseudonym", "pseudonym: userId"),
  },
  {
    guard: "Anfragen tragen das Profil des Kontos",
    file: "ki",
    test: "Gespräch: Aufruf",
    ...editFile("ai/params.ts", "{ user_profile_id: profile }", "{}"),
  },
  {
    guard: "Ein vorhandenes Profil wird nicht neu angelegt",
    file: "profil",
    test: "Profil entsteht einmal",
    ...editFile("_shared/profile.ts", "if ((await attributionOf(admin, userId)).profile) return;", ""),
  },
  {
    guard: "TelefonSeelsorge steht in den Regeln",
    file: "unit/ki",
    test: "Regeln nennen 112",
    ...editFile("ai/prompts/chat.md", " unter 0800 111 0 111", "", { restart: false }),
  },
  {
    guard: "Zu alte Fassung wird abgelehnt",
    file: "unit/ki",
    test: "Ältere Fassung",
    ...editFile(
      "_shared/catalog.ts",
      'number < oldest ? "app_outdated" : "invalid_request"',
      '"invalid_request"',
      { restart: false },
    ),
  },
  {
    guard: "Unbekannte Fehlerarten stehen nicht im Protokoll",
    file: "unit/log",
    test: "Fehlerart und Kennung",
    ...editFile("_shared/log.ts", '?? "other"', "?? (value as never)", { restart: false }),
  },
];

let failed = false;
for (const { guard, file, test, remove, restore } of probes) {
  await remove();
  let text: string;
  let success: boolean;
  try {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "test",
        "--allow-env",
        "--allow-net",
        "--allow-read",
        "--allow-write=.geheim.lokal",
        "--env-file=.env.lokal",
        "--filter",
        test,
        `tests/${file.includes("/") ? file : `integration/${file}`}_test.ts`,
      ],
      env: { NO_COLOR: "1" },
    }).output();
    success = result.success;
    text = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
  } finally {
    await restore();
  }
  // Nur ein verletzter Vergleich zählt, nicht irgendein Absturz.
  const reason = text.split("\n").find((line) => line.includes("AssertionError"))?.trim();
  if (success || !reason) failed = true;
  print(`${success ? "BLIEB GRÜN" : reason ? "rot wie verlangt" : "ANDERER FEHLER"}: ohne „${guard}“`);
  print(`    ${reason ?? text.slice(-1500)}`);
}
await sql.end();
Deno.exit(failed ? 1 : 0);
