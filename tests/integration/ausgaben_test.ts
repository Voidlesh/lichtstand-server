// Die Ausgabengrenze hält bei Abbruch, gelöschtem Konto, totem Worker und gleichzeitigen Anfragen.
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  begin,
  callFunction,
  finish,
  HAIKU,
  newAccount,
  newSession,
  OPUS,
  setSwitch,
  spend,
  spendTotal,
  sql,
  test,
  until,
} from "./_hilfe.ts";

const RESERVED = 300_000;
/** 2000 Eingabe (4000) + 1000 Cache schreiben (2500) + 10000 Cache lesen (1000) + 500 Ausgabe (5000). */
const USAGE = { input: 2000, cache_write: 1000, cache_read: 10_000, output: 500 };
const COST = 12_500;
/** Dieselbe Eingabe, aber 6000 Token Ausgabe (60000). */
const COST_ABORTED = 67_500;

const probe = (token: string, mode: string, hold_ms: number, signal?: AbortSignal, usage: unknown = USAGE) =>
  callFunction("buchung", token, {
    method: "POST",
    body: JSON.stringify({ mode, hold_ms, usage, max_output: 6000 }),
    signal,
  });

const openRequests = async (): Promise<number> => {
  const [row] = await sql`select count(*) as n from public.requests where state = 'open'`;
  return row!.n;
};

test("Strom läuft durch: Reservierung während, echte Kosten danach", async () => {
  const { token } = await newSession();
  const response = await probe(token, "stream", 1500);
  const reader = response.body!.getReader();
  await reader.read();
  assertEquals(await spendTotal(), RESERVED);
  while (!(await reader.read()).done);
  await until("gebucht", async () => await openRequests() === 0);
  assertEquals(await spendTotal(), COST);
});

test("App legt mitten im Strom auf: Eingabe plus Höchstausgabe gebucht", async () => {
  const { token } = await newSession();
  const abort = new AbortController();
  const response = await probe(token, "stream", 20_000, abort.signal);
  await response.body!.getReader().read();
  assertEquals(await openRequests(), 1);
  abort.abort();
  await until("nach dem Auflegen gebucht", async () => await openRequests() === 0);
  assertEquals(await spendTotal(), COST_ABORTED);
});

test("App legt auf, bevor die KI etwas gemeldet hat: Reservierung bleibt", async () => {
  const { userId, token } = await newSession();
  const abort = new AbortController();
  const response = await probe(token, "stream", 2000, abort.signal, null);
  await response.body!.getReader().read();
  abort.abort();
  // Länger als der Strom gedauert hätte: Eine falsche Buchung wäre jetzt da.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assertEquals([await openRequests(), await spendTotal()], [1, RESERVED]);
  const later = new Date(Date.now() + 200_000).toISOString();
  assertEquals((await begin(userId, { at: later })).ok, true);
  assertEquals(await spendTotal(), 2 * RESERVED);
});

test("Konto während des Stroms gelöscht: spend stimmt danach auf den Mikrodollar", async () => {
  const { userId, token } = await newSession();
  await sql`insert into public.spend values (intern.berlin_day(now()), 111)`;
  const response = await probe(token, "stream", 3000);
  const reader = response.body!.getReader();
  await reader.read();
  assertEquals((await callFunction("account", token, { method: "DELETE" })).status, 204);
  assertEquals(await openRequests(), 1, "Der Strom läuft noch");
  assertEquals(await spendTotal(), 111 + RESERVED);
  while (!(await reader.read()).done);
  await until("nach dem Löschen gebucht", async () => await openRequests() === 0);
  assertEquals(await spendTotal(), 111 + COST);
  const [row] = await sql`select count(*) as n from public.requests where user_id = ${userId}`;
  assertEquals(row!.n, 0);

  // Der Verbrauch des gelöschten Kontos zählt weiter gegen Tag und Monat.
  const next = await newAccount();
  for (const key of ["daily_cap_microusd", "monthly_cap_microusd"]) {
    await setSwitch(key, String(111 + COST + RESERVED - 1));
    assertEquals((await begin(next)).code, "budget_used", key);
    await setSwitch(key, "20000000");
  }
});

test("Worker stirbt am Speicherlimit: Reservierung bleibt, nach 3 Minuten geht es weiter", async () => {
  const { userId, token } = await newSession();
  for (let i = 0; i < 2; i++) {
    const response = await probe(token, "crash", 0);
    // Diese Antwort kommt von der Laufzeit. Von uns wäre es {"type":"error","code":…}.
    assertEquals([response.status, (await response.json()).type], [500, undefined]);
  }
  const busy = await probe(token, "crash", 0);
  assertEquals([busy.status, (await busy.json()).code], [429, "busy"]);
  assertEquals([await openRequests(), await spendTotal()], [2, 2 * RESERVED]);

  const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  assertEquals((await begin(userId, { at: inSeconds(150) })).code, "busy");
  assertEquals((await begin(userId, { at: inSeconds(200) })).ok, true);
  assertEquals(await spendTotal(), 3 * RESERVED);
  const [week] = await sql`select intern.week_used(${userId}, intern.berlin_day(now())) as used`;
  assertEquals(week!.used, 3 * RESERVED, "zählt auch in der Woche des Nutzers");
});

test("Abschluss nach dem Zwangsschließen: einmal nach oben, nie nach unten", async () => {
  for (const { output, booked } of [{ output: 40_000, booked: 400_000 }, { output: 100, booked: RESERVED }]) {
    await sql`truncate public.requests, public.spend`;
    const user = await newAccount();
    const { id } = await begin(user, { at: "2026-12-23T12:00:00Z" });
    await begin(user, { at: "2026-12-23T12:05:00Z" });
    const state = async () => {
      const [row] = await sql`select state, cost_microusd, output from public.requests where id = ${id}`;
      return { ...row };
    };
    assertEquals(await state(), { state: "expired", cost_microusd: RESERVED, output: 0 });
    await Promise.all([finish(id, { output }), finish(id, { output })]);
    await finish(id, { output: 90_000 });
    assertEquals(await state(), { state: "done", cost_microusd: booked, output });
    assertEquals(await spend(), { "2026-12-23": booked + RESERVED });
  }
});

test("Kosten über der Reservierung und sehr große Zahlen werden voll gebucht", async () => {
  const user = await newAccount();
  const max = 2 ** 31 - 1;
  const { id } = await begin(user, { model: OPUS });
  await finish(id, { output: 40_000 });
  assertEquals(await spendTotal(), 800_000);

  const huge = await begin(await newAccount());
  await finish(huge.id, { input: max, cache_write: max, cache_read: max, output: max });
  // 2147483647 × (2 + 2,5 + 0,1 + 10) Mikrodollar, aufgerundet
  assertEquals(await spendTotal(), 800_000 + 31_353_261_247);
  assertEquals((await begin(user)).code, "budget_used");
});

test("Tageszeile fehlt: Abschluss wirft, statt still nichts zu buchen", async () => {
  const { id } = await begin(await newAccount());
  await sql`delete from public.spend`;
  await assertRejects(() => finish(id, USAGE), Error, "spend_missing");
  assertEquals(await openRequests(), 1);
});

test("Löschen gleichzeitig mit neuer Anfrage und Abschluss: nichts hängt, jede Buchung zählt", async () => {
  for (let round = 0; round < 15; round++) {
    await sql`truncate public.requests, public.spend`;
    const { userId, token } = await newSession();
    const running = await begin(userId);
    const [removed, started] = await Promise.all([
      callFunction("account", token, { method: "DELETE" }),
      begin(userId).catch(() => ({ ok: false, code: "geworfen" })),
      finish(running.id, USAGE),
    ]);
    assertEquals(removed.status, 204);
    assert(started.ok || started.code === "unauthorized", `Durchlauf ${round}: ${started.code}`);
    const [left] = await sql`select
      (select count(*) from public.accounts where user_id = ${userId}) as accounts,
      (select count(*) from public.requests where user_id = ${userId}) as linked,
      (select sum(cost_microusd) from public.requests)::bigint as booked`;
    assertEquals({ ...left }, { accounts: 0, linked: 0, booked: await spendTotal() });
  }
});

test("Auch eine Ablehnung schließt liegengebliebene Anfragen", async () => {
  const user = await newAccount();
  await begin(user, { at: "2026-12-23T12:00:00Z" });
  await setSwitch("ai", "off");
  assertEquals((await begin(user, { at: "2026-12-23T12:05:00Z" })).code, "ai_off");
  assertEquals(await openRequests(), 0);
});

for (const limit of ["daily_cap_microusd", "monthly_cap_microusd"]) {
  test(`Zwei Konten gleichzeitig, frei ist eine Reservierung (${limit}): 50 Durchläufe, je genau eines`, async () => {
    const [first, second, third] = [await newAccount(), await newAccount(), await newAccount()];
    const at = "2026-12-23T12:00:00Z";
    for (let round = 0; round < 50; round++) {
      await sql`truncate public.requests, public.spend`;
      await setSwitch(limit, "3000000");
      // Am Vortag verbraucht: zählt für den Monat, nicht für den Tag.
      await sql`insert into public.spend values ('2026-12-22', 1000)`;
      const running = await begin(third, { at });
      const used = RESERVED + (limit === "monthly_cap_microusd" ? 1000 : 0);
      await setSwitch(limit, String(used + RESERVED));

      // Dazu bucht eine laufende Anfrage genau ihre Reservierung ab (30000 Token Ausgabe).
      const [a, b] = await Promise.all([
        begin(first, { at }),
        begin(second, { at }),
        finish(running.id, { output: 30_000 }),
      ]);
      assertEquals([a.ok, b.ok].sort(), [false, true], `Durchlauf ${round}`);
      assertEquals((a.ok ? b : a).code, "budget_used");
      assertEquals(await spend(), { "2026-12-22": 1000, "2026-12-23": 2 * RESERVED });
    }
  });
}

test("finish_request mehrfach und gleichzeitig: einmal gebucht", async () => {
  const user = await newAccount();
  await begin(user);
  const { id } = await begin(user);
  await Promise.all(Array.from({ length: 5 }, () => finish(id, USAGE)));
  await finish(id, { output: 1 });
  assertEquals(await spendTotal(), RESERVED + COST);
});

test("Anfrage über Mitternacht zählt am Tag und im Monat des Beginns", async () => {
  const user = await newAccount();
  const { id } = await begin(user, { at: "2026-12-31T22:59:30Z" });
  await begin(user, { at: "2026-12-31T23:00:30Z" });
  await finish(id, USAGE);
  assertEquals(await spend(), { "2026-12-31": COST, "2027-01-01": RESERVED });
});

test("Preise gegen von Hand gerechnete Beispiele, angebrochene Mikrodollar aufgerundet", async () => {
  const usage = { input: 10_000, cache_write: 2000, cache_read: 50_000, output: 1500 };
  const cases = [
    { kind: "chat", model: "claude-sonnet-5-6", usage, cost: 45_000 },
    { kind: "chat", model: OPUS, usage, cost: 90_000 },
    { kind: "cards", model: HAIKU, usage, cost: 2500 },
    // Haiku: bis 100000 Token Eingabe samt Cache der kleine Preis, darüber für alles der große.
    { kind: "cards", model: HAIKU, usage: { input: 100_000, output: 1000 }, cost: 10_500 },
    { kind: "cards", model: HAIKU, usage: { input: 100_001, output: 1000 }, cost: 52_501 },
    {
      kind: "cards",
      model: HAIKU,
      usage: { input: 20_000, cache_write: 30_000, cache_read: 50_000, output: 1000 },
      cost: 6750,
    },
    {
      kind: "cards",
      model: HAIKU,
      usage: { input: 20_000, cache_write: 30_000, cache_read: 50_001, output: 1000 },
      cost: 33_751,
    },
    { kind: "chat", model: "claude-sonnet-5-6", usage: { input: 150_000 }, cost: 300_000 },
    { kind: "chat", model: "claude-sonnet-5-6", usage: { cache_read: 1 }, cost: 1 },
    // Jede Suche 10000 Mikrodollar, zusätzlich zu den Token.
    { kind: "research", model: "claude-sonnet-5-6", usage: { ...usage, searches: 3 }, cost: 75_000 },
    { kind: "research", model: "claude-sonnet-5-6", usage: { searches: 1 }, cost: 10_000 },
  ];
  await setSwitch("research", "on");
  for (const { kind, model, usage, cost } of cases) {
    await sql`truncate public.requests, public.spend`;
    const { id } = await begin(await newAccount(), { kind, model });
    await finish(id, usage);
    assertEquals(await spendTotal(), cost, `${model} ${JSON.stringify(usage)}`);
  }
});

test("Unbrauchbare Zahlen: Reservierung bleibt stehen", async () => {
  const { id } = await begin(await newAccount());
  await assertRejects(() => finish(id, { output: -1 }));
  await assertRejects(() => sql`select public.finish_request(${id}::uuid, '{"input": 1}'::jsonb)`);
  await assertRejects(() => finish(id, { input: 2 ** 31 }));
  assertEquals(await spendTotal(), RESERVED);
  assert(await openRequests() === 1);
});
