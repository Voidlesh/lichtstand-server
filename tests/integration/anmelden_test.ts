// Ohne gültigen Einladungscode gibt es kein anonymes Konto. Mit Apple geht es ohne: apple_test.ts.
import { assert, assertEquals } from "@std/assert";
import { decodeJwt } from "jose";
import {
  API,
  invite,
  PUBLISHABLE,
  SECRET,
  signup,
  sql,
  test,
  userCount,
  usesLeft,
  withReplaced,
} from "./_hilfe.ts";

/** Wie ein echtes Projekt, bei dem niemand den Hook eingeschaltet hat. */
const withoutHook = (fn: () => Promise<void>) =>
  withReplaced(
    "intern.check_invite(jsonb)",
    `create or replace function intern.check_invite(event jsonb) returns jsonb
     language sql security definer set search_path = '' as $$ select '{}'::jsonb $$`,
    fn,
  );

async function badCodes(): Promise<Record<string, string | undefined>> {
  const used = await invite();
  assertEquals((await signup(used)).status, 200);
  return {
    ohne: undefined,
    leer: "",
    falsch: "AAAAA-AAAAA",
    abgelaufen: await invite(1, -1),
    verbraucht: used,
  };
}

test("Gültiger Code: Konto mit seiner Stufe, Code abgezogen und nirgends mehr zu finden", async () => {
  const code = await invite(2);
  const response = await signup(code);
  const session = await response.json();
  assertEquals(response.status, 200, "Der Hook sieht den Code bei anonymer Anmeldung nicht");

  const [account] = await sql`select tier, blocked from public.accounts where user_id = ${session.user.id}`;
  assertEquals({ ...account }, { tier: "alle", blocked: false });
  assertEquals(await usesLeft(code), 1);

  assertEquals(session.user.is_anonymous, true);
  assert(!JSON.stringify(session).includes(code), "Code in der Antwort");
  assert(!JSON.stringify(decodeJwt(session.access_token)).includes(code), "Code im Token");
  const [left] = await sql`select
    (select count(*) from auth.users u where u::text like ${`%${code}%`}) +
    (select count(*) from auth.audit_log_entries a where a::text like ${`%${code}%`}) as n`;
  assertEquals(left!.n, 0);
});

test("Der Code gilt auch klein geschrieben und ohne Strich", async () => {
  const code = await invite();
  assertEquals((await signup(code.replace("-", "").toLowerCase())).status, 200);
});

test("Schlechter Code: 403 invite_invalid und kein Eintrag in auth.users", async () => {
  for (const [name, code] of Object.entries(await badCodes())) {
    const before = await userCount();
    const response = await signup(code);
    const text = await response.text();
    assertEquals(response.status, 403, name);
    assert(text.includes("invite_invalid"), name);
    assertEquals(await userCount(), before, name);
  }
});

test("Hook aus: auch dann entsteht ohne gültigen Code kein Konto", async () => {
  const codes = await badCodes();
  await withoutHook(async () => {
    for (const [name, code] of Object.entries(codes)) {
      const before = await userCount();
      const response = await signup(code);
      await response.body?.cancel();
      assertEquals(await userCount(), before, name);
      assertEquals(response.status, 500, name);
    }
    assertEquals((await signup(await invite())).status, 200, "Gegenstück: gültiger Code geht");
  });
});

const MAIL = { email: "test@example.com", password: "nur-ein-test-1" };

test("Admin-Schnittstelle: Dort läuft kein Hook, der Trigger wirft trotzdem", async () => {
  const create = async (metadata: Record<string, unknown>) => {
    const response = await fetch(`${API}/auth/v1/admin/users`, {
      method: "POST",
      headers: { apikey: SECRET, "content-type": "application/json" },
      body: JSON.stringify({ ...MAIL, user_metadata: metadata }),
    });
    const { id, message } = await response.json();
    if (id) await sql`delete from auth.users where id = ${id}`;
    return [response.status, message];
  };
  assertEquals(await create({}), [500, "invite_invalid"]);
  assertEquals(await create({ invite: "AAAAA-AAAAA" }), [500, "invite_invalid"]);
  assertEquals(await create({ invite: await invite() }), [200, undefined], "Gegenstück: mit Code geht es");
});

test("E-Mail und Telefon sind als Anbieter aus, auch mit gültigem Code", async () => {
  const before = await userCount();
  const code = await invite(10);
  const attempts: [string, Record<string, unknown>, string][] = [
    ["signup", MAIL, "email_provider_disabled"],
    ["otp", { email: MAIL.email, create_user: true }, "email_provider_disabled"],
    ["signup", { phone: "491700000000", password: MAIL.password }, "phone_provider_disabled"],
    ["otp", { phone: "491700000000", create_user: true }, "phone_provider_disabled"],
  ];
  for (const [path, body, expected] of attempts) {
    const response = await fetch(`${API}/auth/v1/${path}`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
      body: JSON.stringify({ ...body, data: { invite: code } }),
    });
    assertEquals((await response.json()).error_code, expected, `${path} ${Object.keys(body)[0]}`);
  }
  assertEquals(await userCount(), before);
  assertEquals(await usesLeft(code), 10);
});

test("Zwei gleichzeitig mit einem Code für eine Nutzung: genau eine klappt", async () => {
  for (let round = 0; round < 10; round++) {
    const code = await invite();
    const before = await userCount();
    const responses = await Promise.all([signup(code), signup(code)]);
    for (const response of responses) await response.body?.cancel();
    const statuses = responses.map((response) => response.status).sort();
    assertEquals(statuses[0], 200);
    assert(statuses[1] === 403 || statuses[1] === 500, `Status ${statuses[1]}`);
    assertEquals(await userCount(), before + 1);
    assertEquals(await usesLeft(code), 0);
  }
});

test("Scheitert das Anlegen, ist die Nutzung noch da", async () => {
  const code = await invite();
  const before = await userCount();
  await sql.unsafe("alter table public.accounts add constraint test_bruch check (false) not valid");
  try {
    const response = await signup(code);
    await response.body?.cancel();
    assertEquals(response.status, 500);
  } finally {
    await sql.unsafe("alter table public.accounts drop constraint test_bruch");
  }
  assertEquals(await userCount(), before);
  assertEquals(await usesLeft(code), 1);
  assertEquals((await signup(code)).status, 200);
});
