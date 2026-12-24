// Nimmt je einen Schutz heraus und verlangt, dass der zugehörige Test rot wird. Danach kommt der Schutz zurück.
import { print } from "../scripts/_werkzeug.ts";
import { callFunction, sql, until } from "./integration/_hilfe.ts";

interface Probe {
  guard: string;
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

/** Ändert eine gemeinsame Datei der Functions. Ohne Neustart liefe der alte Worker weiter. */
function editFile(name: string, from: string, to: string): Pick<Probe, "remove" | "restore"> {
  const path = new URL(`../supabase/functions/_shared/${name}`, import.meta.url);
  const source = Deno.readTextFileSync(path);
  if (source.split(from).length !== 2) throw new Error(`Stelle nicht eindeutig in ${name}: ${from}`);
  const write = async (text: string) => {
    await Deno.writeTextFile(path, text);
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
    ...editFile("quota.ts", "output: maxOutput", "output: 0"),
  },
  {
    guard: "Ohne gemeldete Eingabe wird nicht abgeschlossen",
    file: "ausgaben",
    test: "App legt auf, bevor",
    ...editFile(
      "quota.ts",
      "return reported && {",
      "return { input: 0, cache_write: 0, cache_read: 0,",
    ),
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
        `tests/integration/${file}_test.ts`,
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
