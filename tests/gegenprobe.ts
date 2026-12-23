// Nimmt je einen Schutz heraus und verlangt, dass der zugehörige Test rot wird. Danach kommt der Schutz zurück.
import { print } from "../scripts/_werkzeug.ts";
import { sql } from "./integration/_hilfe.ts";

interface Probe {
  guard: string;
  file: string;
  test: string;
  remove: () => Promise<unknown>;
  restore: () => Promise<unknown>;
}

/** Ändert eine SQL-Funktion an genau einer Stelle. */
function edit(name: string, from: string, to: string): Pick<Probe, "remove" | "restore"> {
  let source = "";
  return {
    remove: async () => {
      const [row] = await sql`select pg_get_functiondef(${name}::regprocedure) as source`;
      source = row!.source;
      if (source.split(from).length !== 2) throw new Error(`Stelle nicht eindeutig in ${name}: ${from}`);
      await sql.unsafe(source.replace(from, to));
    },
    restore: () => sql.unsafe(source),
  };
}

function statements(remove: string, restore: string): Pick<Probe, "remove" | "restore"> {
  return { remove: () => sql.unsafe(remove), restore: () => sql.unsafe(restore) };
}

const BEGIN = "intern.begin_request(uuid, text, text, integer, timestamptz)";

const probes: Probe[] = [
  {
    guard: "Hook lehnt schlechte Codes ab",
    file: "anmelden",
    test: "Schlechter Code",
    ...edit("intern.check_invite(jsonb)", '{"error": {"http_code": 403, "message": "invite_invalid"}}', "{}"),
  },
  {
    guard: "Trigger wirft ohne gültigen Code",
    file: "anmelden",
    test: "Hook aus",
    ...edit("intern.create_account()", "raise exception 'invite_invalid'", "return null"),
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
    ...edit(BEGIN, "where day = v_day for update;", "where day = v_day; perform pg_sleep(0.02);"),
  },
  {
    guard: "finish_request bucht nur einmal",
    file: "ausgaben",
    test: "finish_request mehrfach",
    ...edit("public.finish_request(uuid, jsonb)", "or v_request.state = 'done'", ""),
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
    ...edit(BEGIN, "set state = 'done'", "set state = 'done', cost_microusd = 0"),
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
        "--allow-write=.codes.lokal",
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
