// Jede Ablehnung, Wochen- und Tageswechsel, Nachtlauf. Die Zeit geben die Tests als p_now vor.
import { assertEquals } from "@std/assert";
import {
  type Begin,
  begin,
  finish,
  HAIKU,
  newAccount,
  OPUS,
  setSwitch,
  SONNET,
  spend,
  sql,
  test,
} from "./_hilfe.ts";

const outcome = (result: Begin) => result.ok ? "ok" : result.code;

async function book(user: string, day: string, microusd: number, images = 0): Promise<void> {
  await sql`insert into public.requests (user_id, at, kind, model, state, day, cost_microusd, images)
    values (${user}, ${day}::date, 'chat', ${SONNET}, 'done', ${day}, ${microusd}, ${images})`;
}

test("Angenommen: volle Reservierung steht sofort in requests und spend", async () => {
  const cases = [
    { kind: "chat", model: SONNET, reserved: 300_000 },
    { kind: "chat", model: OPUS, reserved: 550_000 },
    { kind: "meal", model: SONNET, reserved: 300_000 },
    { kind: "cards", model: HAIKU, reserved: 10_000 },
    { kind: "research", model: SONNET, reserved: 400_000 },
  ];
  await setSwitch("research", "on");
  let total = 0;
  for (const { kind, model, reserved } of cases) {
    const result = await begin(await newAccount(), { kind, model, at: "2026-12-23T12:00:00Z" });
    assertEquals([result.ok, result.day, result.reserved], [true, "2026-12-23", reserved]);
    const [row] = await sql`select state, cost_microusd from public.requests where id = ${result.id}`;
    assertEquals({ ...row }, { state: "open", cost_microusd: reserved });
    total += reserved;
    assertEquals(await spend(), { "2026-12-23": total });
  }
});

test("Jede Ablehnung einzeln, keine bucht etwas", async () => {
  const at = "2026-12-23T12:00:00Z";
  const day = "2026-12-23";
  const cases: Record<string, (user: string) => Promise<Begin>> = {
    unauthorized: () => begin(crypto.randomUUID(), { at }),
    ai_off: async (user) => {
      await setSwitch("ai", "off");
      return await begin(user, { at });
    },
    blocked: async (user) => {
      await sql`update public.accounts set blocked = true where user_id = ${user}`;
      return await begin(user, { at });
    },
    research_off: (user) => begin(user, { kind: "research", at }),
    model_not_allowed: (user) => begin(user, { model: HAIKU, at }),
    photo_limit: async (user) => {
      await book(user, day, 0, 29);
      return await begin(user, { images: 2, at });
    },
    quota_used: async (user) => {
      await book(user, day, 1_500_000);
      return await begin(user, { at });
    },
    budget_used: async (user) => {
      await setSwitch("daily_cap_microusd", "299999");
      return await begin(user, { at });
    },
  };
  for (const [code, run] of Object.entries(cases)) {
    await sql`truncate public.requests`;
    await setSwitch("ai", "on");
    const result = await run(await newAccount());
    const expected = code === "quota_used"
      ? { ok: false, code, resets_at: "2026-12-27T23:00:00Z" }
      : { ok: false, code };
    assertEquals(result as unknown, expected);
    const [open] = await sql`select count(*) as n from public.requests where state = 'open'`;
    assertEquals([open!.n, await spend()], [0, {}], code);
  }
});

test("Unbrauchbare Fotozahl: Ablehnung statt Fehler, die alte Anfrage wird trotzdem geschlossen", async () => {
  const cases: [number | null, string][] = [
    [null, "invalid_request"],
    [-1, "invalid_request"],
    [-(2 ** 31), "invalid_request"],
    [2 ** 31 - 1, "photo_limit"], // mit dem Foto davor mehr, als in `int` passt
  ];
  for (const [images, code] of cases) {
    const user = await newAccount();
    const old = await begin(user, { images: 1, at: "2026-12-23T12:00:00Z" });
    const before = await spend();
    const result = await begin(user, { images, at: "2026-12-23T12:05:00Z" })
      .catch(() => ({ ok: false, code: "geworfen" }));
    assertEquals(result.code, code, String(images));
    const rows = await sql`select id, state from public.requests where user_id = ${user}`;
    assertEquals(rows.map((row) => ({ ...row })), [{ id: old.id, state: "expired" }], String(images));
    assertEquals(await spend(), before);
  }
});

test("Schalter fehlt oder ist unlesbar: lieber zu als offen", async () => {
  const user = await newAccount();
  await sql`delete from public.switches where key = 'ai'`;
  assertEquals(outcome(await begin(user)), "ai_off");
  await setSwitch("ai", "on");
  for (const key of ["daily_cap_microusd", "monthly_cap_microusd"]) {
    await setSwitch(key, "viel");
    assertEquals(outcome(await begin(user)), "budget_used");
    await sql`delete from public.switches where key = ${key}`;
    assertEquals(outcome(await begin(user)), "budget_used");
    await setSwitch(key, "20000000");
  }
  assertEquals(outcome(await begin(user)), "ok");
});

test("Nach allen Migrationen sind KI, eigene KI und Recherche aus, auch wenn sie vorher an waren", async () => {
  const folder = new URL("../../supabase/migrations/", import.meta.url);
  const files = [...Deno.readDirSync(folder)].map(({ name }) => name).sort();
  // `reset` stellt die Schalter vor jedem Test, deshalb laufen hier alle Änderungen an der Tabelle noch einmal.
  const changes = files.flatMap((name) =>
    Deno.readTextFileSync(new URL(name, folder)).match(
      /^(insert into|update|delete from) public\.switches\b[^;]*;/gm,
    ) ?? []
  );
  const undo = new Error("zurück");
  const after = async (before: Record<string, string>) => {
    let rows: { key: string; value: string }[] = [];
    await sql.begin(async (own) => {
      await own`delete from public.switches`;
      for (const [at, change] of changes.entries()) {
        await own.unsafe(change);
        if (at > 0) continue;
        for (const [key, value] of Object.entries(before)) {
          await own`insert into public.switches (key, value) values (${key}, ${value})
            on conflict (key) do update set value = excluded.value`;
        }
      }
      rows = await own`select key, value from public.switches where value in ('on', 'off') order by key`;
      throw undo;
    }).catch((error) => {
      if (error !== undo) throw error;
    });
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  };
  // Ein neuer Schalter fällt hier auf. `sync` allein ruft keine KI auf und gibt nichts an eine heraus.
  const expected = { ai: "off", mcp: "off", research: "off", sync: "on" };
  assertEquals(await after({}), expected);
  assertEquals(await after({ ai: "on", mcp: "on", research: "on" }), expected);
});

test("Recherche: nur mit eigenem Schalter, „KI aus“ geht vor, alles andere geht ohne ihn", async () => {
  const user = await newAccount();
  const research = async () => outcome(await begin(user, { kind: "research" }));
  assertEquals([await research(), outcome(await begin(user))], ["research_off", "ok"]);
  await setSwitch("research", "on");
  assertEquals(await research(), "ok");
  await setSwitch("ai", "off");
  await setSwitch("research", "off");
  assertEquals(await research(), "ai_off");
  await setSwitch("ai", "on");
  await sql`delete from public.switches where key = 'research'`;
  assertEquals(await research(), "research_off", "fehlt der Schalter, ist sie aus");
});

test("Modell: nur erlaubte Paare, bei chat zählt die Stufe", async () => {
  const user = await newAccount();
  assertEquals(outcome(await begin(user, { kind: "meal", model: OPUS })), "model_not_allowed");
  assertEquals(outcome(await begin(user, { kind: "anderes" })), "model_not_allowed");
  assertEquals(outcome(await begin(user, { model: "claude-anderes" })), "model_not_allowed");
  await sql`insert into public.tiers (id, rank, weekly_microusd, photos_per_day, models, sync, mcp_read, mcp_write)
    values ('test_klein', 1, 1500000, 30, '{standard}', true, true, true) on conflict do nothing`;
  await sql`update public.accounts set tier = 'test_klein' where user_id = ${user}`;
  assertEquals(outcome(await begin(user, { model: OPUS })), "model_not_allowed");
  assertEquals(outcome(await begin(user)), "ok");
});

test("Fotos: genau bis zur Grenze, ohne Foto geht es weiter, um Mitternacht neu", async () => {
  const user = await newAccount();
  await book(user, "2026-12-23", 0, 29);
  const evening = "2026-12-23T22:59:59Z"; // 23:59:59 in Berlin
  assertEquals(outcome(await begin(user, { images: 1, at: evening })), "ok");
  assertEquals(outcome(await begin(user, { images: 1, at: evening })), "photo_limit");
  assertEquals(outcome(await begin(user, { images: 0, at: evening })), "ok");
  const other = await newAccount();
  await book(other, "2026-12-23", 0, 30);
  assertEquals(outcome(await begin(other, { images: 30, at: "2026-12-23T23:00:00Z" })), "ok");
});

test("Woche beginnt Montag 00:00 in Berlin, im Winter, im Sommer und bei der Umstellung", async () => {
  const mondays = [
    "2026-12-27T23:00:00Z", // Winter
    "2026-07-05T22:00:00Z", // Sommer
    "2026-03-29T22:00:00Z", // Sonntag davor Wechsel auf Sommerzeit
    "2026-10-25T23:00:00Z", // Sonntag davor Wechsel auf Winterzeit
  ];
  for (const monday of mondays) {
    const user = await newAccount();
    const sunday = new Date(Date.parse(monday) - 1000).toISOString();
    const [row] = await sql`select intern.berlin_day(${sunday}::timestamptz)::text as day`;
    await book(user, row!.day, 1_500_000);
    const before = await begin(user, { at: sunday });
    assertEquals([before.code, before.resets_at], ["quota_used", monday]);
    assertEquals(outcome(await begin(user, { at: monday })), "ok", monday);
  }
});

test("Wer noch Rest hat, darf fragen, auch wenn die Reservierung größer ist", async () => {
  const user = await newAccount();
  await book(user, "2026-12-23", 1_499_999);
  assertEquals(outcome(await begin(user, { at: "2026-12-23T12:00:00Z" })), "ok");
  assertEquals(outcome(await begin(user, { at: "2026-12-23T12:00:00Z" })), "quota_used");
});

test("10 gleichzeitige Anfragen: genau 2 offen, der Rest busy", async () => {
  const user = await newAccount();
  const results = await Promise.all(Array.from({ length: 10 }, () => begin(user)));
  assertEquals(results.map(outcome).sort(), [...Array(8).fill("busy"), "ok", "ok"]);
  await finish(results.find((result) => result.ok)!.id);
  assertEquals(outcome(await begin(user)), "ok");
});

test("Nachtlauf löscht alte Konten und Anfragen, spend bleibt", async () => {
  const [stale, active] = [await newAccount(), await newAccount()];
  const now = "2026-12-23T03:15:00Z";
  await sql`update public.accounts set last_seen = '2026-12-23'`;
  await sql`update public.accounts set last_seen = '2026-06-25' where user_id = ${stale}`; // 181 Tage
  await sql`update public.accounts set last_seen = '2026-06-26' where user_id = ${active}`; // 180 Tage
  await book(active, "2026-09-23", 5); // 91 Tage
  await book(active, "2026-09-24", 7); // 90 Tage
  await sql`insert into public.spend values ('2026-01-01', 5)`;
  await sql`delete from auth.audit_log_entries`;
  await sql`insert into auth.audit_log_entries (id, payload, created_at) values
    (gen_random_uuid(), '{"n": 1}', '2026-12-16T03:14:59Z'),
    (gen_random_uuid(), '{"n": 2}', '2026-12-16T03:15:00Z')`; // genau 7 Tage
  await sql`select intern.nightly(${now}::timestamptz)`;

  const users = await sql`select id from auth.users where id in (${stale}, ${active})`;
  assertEquals(users.map((user) => user.id), [active]);
  const kept = await sql`select cost_microusd from public.requests`;
  assertEquals(kept.map((row) => row.cost_microusd), [7]);
  assertEquals(await spend(), { "2026-01-01": 5 });
  const audit = await sql`select payload ->> 'n' as n from auth.audit_log_entries`;
  assertEquals(audit.map((row) => row.n), ["2"]);

  const jobs = await sql`select schedule, command, active from cron.job where jobname = 'nachtlauf'`;
  assertEquals(jobs.map((job) => ({ ...job })), [
    { schedule: "15 3 * * *", command: "select intern.nightly(now())", active: true },
  ]);
});

test("Nachtlauf: Ein gescheiterter Schritt hält die anderen nicht auf", async () => {
  const now = "2026-12-23T03:15:00Z";
  const stale = await newAccount();
  await sql`update public.accounts set last_seen = '2026-01-01' where user_id = ${stale}`;
  await sql`insert into public.requests (at, kind, model, state, day, cost_microusd)
    values ('2026-01-01T12:00:00Z', 'chat', 'claude-sonnet-5-6', 'done', '2026-01-01', 5)`;
  // Postgres protokolliert den Text der Anlage, deshalb entsteht die Marke erst beim Auslösen.
  await sql.unsafe(`create function public.probe_fails() returns trigger language plpgsql
    as $$ begin raise exception '%-nachtlauf', 'GEHEIM'; end $$;
    create trigger probe_fails before delete on public.accounts for each row execute function public.probe_fails()`);
  try {
    await sql`select intern.nightly(${now}::timestamptz)`;
  } finally {
    await sql.unsafe("drop function public.probe_fails() cascade");
  }
  const [left] = await sql`select (select count(*) from public.requests) as requests,
    (select count(*) from public.accounts where user_id = ${stale}) as accounts`;
  assertEquals({ ...left }, { requests: 0, accounts: 1 });
});
