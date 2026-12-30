// „Mit Apple anmelden“: Konto ohne Code und ohne KI, Code nachreichen, Verknüpfen, Löschen mit Widerruf.
import { assert, assertEquals, assertMatch } from "@std/assert";
import { decodeJwt } from "jose";
import { FakeAnthropic } from "../nachgestellt/anthropic.ts";
import { newSub } from "../nachgestellt/apple.ts";
import { appleLogin, newAppleSession, testApple } from "./_apple.ts";
import {
  API,
  begin,
  callFunction,
  finish,
  invite,
  newSession,
  noteSecrets,
  PUBLISHABLE,
  SECRET,
  setSwitch,
  signup,
  spendTotal,
  sql,
  test,
  until,
  userCount,
  usesLeft,
  withReplaced,
} from "./_hilfe.ts";
import { cards, chat, meal, research, send } from "./_ki.ts";
import { App, AREAS, callTool, connectAi, example, type Reply, reply } from "./_verbinden.ts";
import { hashCode, newCode } from "../../supabase/functions/_shared/code.ts";

const withoutHook = (fn: () => Promise<void>) =>
  withReplaced(
    "intern.check_invite(jsonb)",
    `create or replace function intern.check_invite(event jsonb) returns jsonb
     language sql security definer set search_path = '' as $$ select '{}'::jsonb $$`,
    fn,
  );

const redeem = (token: string, code: unknown): Promise<Reply> =>
  reply(callFunction("account/invite", token, { method: "POST", body: JSON.stringify({ code }) }));
const remove = (token: string, body?: unknown): Promise<Reply> =>
  reply(callFunction("account", token, { method: "DELETE", body: JSON.stringify(body) }));
const show = async (token: string) => (await reply(callFunction("account", token))).body;
const tierOf = async (userId: string): Promise<string | undefined> => {
  const [row] = await sql`select tier from public.accounts where user_id = ${userId}`;
  return row?.tier;
};
const outcome = ({ status, body }: Reply) => [status, body?.code ?? null];

async function newEmail(): Promise<string> {
  const email = `Geheim-${crypto.randomUUID().slice(0, 8)}@privaterelay.example`;
  await noteSecrets(email, email.toLowerCase());
  return email;
}

/** Sucht in jeder Tabelle von Supabase Auth. */
async function foundInAuth(text: string): Promise<string[]> {
  const tables = await sql`select c.relname as name from pg_class c
    where c.relnamespace = 'auth'::regnamespace and c.relkind = 'r'`;
  assert(tables.length > 10, "Tabellen nicht gefunden");
  const found = [];
  for (const { name } of tables) {
    const [row] = await sql`select count(*) as n from ${
      sql(`auth.${name}`)
    } t where t::text ilike ${`%${text}%`}`;
    if (row!.n > 0) found.push(name);
  }
  return found;
}

testApple("Apple ohne Code: ein Konto ohne KI, Abgleich und eigene KI gehen", async () => {
  const { userId, token } = await newAppleSession();
  assertEquals(await tierOf(userId), "ohne_ki");
  const { quota, ...body } = await show(token);
  assertEquals(body, {
    features: { ai: false, sync: true, mcp_read: true, mcp_write: true },
    models: [],
    photos_left: 0,
    needs_invite: true,
    apple: true,
    sharing: Object.fromEntries(AREAS.map((area) => [area, 1])),
  });
  assertEquals(quota.used, 1);

  const app = new App({ userId, token, refresh: "" });
  assertEquals((await app.put("sleep", example("sleep"))).status, 204);
  const { token: aiToken } = await connectAi(app);
  assertEquals((await callTool(aiToken, "get_overview")).isError, false);
});

testApple("Anthropic erfährt erst von einem Konto, wenn es KI hat", async () => {
  const anthropic = new FakeAnthropic();
  try {
    const { userId, token } = await newAppleSession();
    await show(token);
    // Ein anderes Konto mit KI zeigt, dass das Anlegen in dieser Zeit durch wäre.
    const witness = await newSession();
    await show(witness.token);
    const profileOf = async (user: string) => {
      const [row] = await sql`select anthropic_profile as p from public.accounts where user_id = ${user}`;
      return row!.p;
    };
    await until("Profil des anderen Kontos", async () => await profileOf(witness.userId) !== null);
    assertEquals([await profileOf(userId), anthropic.profiles.size], [null, 1]);
    assertEquals((await redeem(token, await invite())).status, 200);
    await until("Profil nach dem Code", async () => await profileOf(userId) !== null);
  } finally {
    await anthropic.stop();
  }
});

testApple("Von Apple bleibt nur die Kennung, auch wenn eine E-Mail im Token steht", async () => {
  const email = await newEmail();
  const { userId, sub, refresh } = await newAppleSession({ email });
  await newAppleSession({ sub, email });
  assertEquals(await foundInAuth(email), []);

  const [user] = await sql`select email, is_anonymous, raw_user_meta_data as meta,
    raw_app_meta_data ->> 'provider' as provider from auth.users where id = ${userId}`;
  assertEquals({ ...user }, { email: null, is_anonymous: false, meta: { invite: null }, provider: "apple" });
  const identities = await sql`select identity_data, email from auth.identities where user_id = ${userId}`;
  assertEquals(identities.map((row) => ({ ...row })), [{ identity_data: { sub }, email: null }]);

  const refreshed = await reply(fetch(`${API}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: refresh }),
  }));
  assertEquals(refreshed.status, 200);
  await noteSecrets(refreshed.body.access_token, refreshed.body.refresh_token);
  const claims = JSON.stringify(decodeJwt(refreshed.body.access_token)).toLowerCase();
  assert(!claims.includes("privaterelay") && !claims.includes(sub), claims);
});

testApple("Verschiedene Apple-Konten bleiben getrennt, dasselbe kommt in sein Konto zurück", async () => {
  const [first, second] = [await newAppleSession(), await newAppleSession()];
  assert(first.userId !== second.userId);
  assertEquals((await newAppleSession({ sub: first.sub })).userId, first.userId);
  const email = await newEmail();
  const [third, fourth] = [await newAppleSession({ email }), await newAppleSession({ email })];
  assert(third.userId !== fourth.userId, "Gleiche E-Mail, aber zwei Kennungen bei Apple");
});

testApple("Wer die E-Mail zuerst besetzt, bekommt das spätere Apple-Konto nicht", async () => {
  // Der Weg mit dem Secret Key, weil E-Mail als Anbieter aus ist. Gemeint ist jeder Nutzer mit dieser Adresse. Supabase
  // Auth protokolliert sie dabei, deshalb ist sie hier nicht als Geheimnis vermerkt.
  const email = `${crypto.randomUUID()}@example.com`;
  const created = await reply(fetch(`${API}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: SECRET, "content-type": "application/json" },
    body: JSON.stringify({ email, email_confirm: true, user_metadata: { invite: await invite() } }),
  }));
  assertEquals(created.status, 200);
  const squatter = await newSession();
  await reply(fetch(`${API}/auth/v1/user`, {
    method: "PUT",
    headers: {
      apikey: PUBLISHABLE,
      authorization: `Bearer ${squatter.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, data: { email, provider: "apple" } }),
  }));
  const { userId } = await newAppleSession({ email });
  assert(userId !== created.body.id && userId !== squatter.userId, "Apple hängt an einem fremden Konto");
  assertEquals((await foundInAuth(email)).filter((table) => table !== "audit_log_entries"), []);
  await sql`delete from auth.users where id = ${created.body.id}`;
});

const CLAIMS = {
  provider: "apple",
  providers: ["apple"],
  iss: "https://appleid.apple.com",
  app_metadata: { provider: "apple", providers: ["apple"] },
};

test("Apple nur behauptet: anonym bleibt ohne Code gesperrt, auch ohne Hook", async () => {
  const attempt = async () => {
    const before = await userCount();
    const { status } = await reply(fetch(`${API}/auth/v1/signup`, {
      method: "POST",
      headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
      body: JSON.stringify({ data: CLAIMS, ...CLAIMS, is_anonymous: false }),
    }));
    assertEquals(await userCount(), before);
    return status;
  };
  assertEquals(await attempt(), 403);
  await withoutHook(async () => assertEquals(await attempt(), 500));
});

testApple("Ein falsches Token von Apple legt nichts an", async () => {
  const before = await userCount();
  const bad: Record<string, Parameters<typeof appleLogin>[0]> = {
    "fremder Schlüssel": { token: { isForged: true } },
    "andere App": { token: { aud: "de.example.andere" } },
    "abgelaufen": { token: { expires: "-10m" } },
    "anderer Nonce": { body: { nonce: "anderer" } },
    "ohne Nonce in der Anfrage": { body: { nonce: undefined } },
    "ohne Nonce im Token": { token: { nonce: undefined } },
    "anderer Anbieter": { body: { provider: "google" } },
  };
  for (const [name, login] of Object.entries(bad)) {
    const { status, body } = await appleLogin(login);
    assertEquals(status, 400, `${name}: ${JSON.stringify(body)}`);
  }
  assertEquals(await userCount(), before);
  await newAppleSession();
});

test("Der Weg über den Browser bleibt zu, auch für Apple", async () => {
  for (const provider of ["apple", "google", "github"]) {
    const response = await fetch(`${API}/auth/v1/authorize?provider=${provider}`, { redirect: "manual" });
    await response.body?.cancel();
    assertEquals([response.status, response.headers.get("location")], [400, null], provider);
  }
});

testApple("Grenze für neue Konten ohne Code: gleichzeitig genau so viele wie erlaubt", async () => {
  const old = await newAppleSession();
  const [today] = await sql`select count(*) as n from public.accounts
    where tier = 'ohne_ki' and intern.berlin_day(created_at) = intern.berlin_day(now())`;
  const fill = async (free: number, refused: number) => {
    await setSwitch("daily_new_accounts", String(today!.n + free));
    const before = await userCount();
    const answers = await Promise.all(Array.from({ length: 4 }, () => appleLogin()));
    assertEquals(answers.filter(({ status }) => status === 200).length, free);
    assertEquals(await userCount(), before + free);
    const next = await appleLogin();
    assertEquals(next.status, refused, JSON.stringify(next.body));
    if (refused === 429) assert(JSON.stringify(next.body).includes("signups_full"));
    today!.n += free;
  };
  await fill(2, 429);
  await withoutHook(() => fill(2, 500));
  assertEquals(
    (await newAppleSession({ sub: old.sub })).userId,
    old.userId,
    "Vorhandene melden sich weiter an",
  );
  assertEquals((await signup(await invite())).status, 200, "Mit Code gilt die Grenze nicht");
  await sql`delete from public.switches where key = 'daily_new_accounts'`;
  assertEquals((await appleLogin()).status, 429, "Ohne Schalter ist es zu");
});

testApple("Code einlösen: Das Konto bekommt die Stufe, der Code zählt einmal", async () => {
  const { userId, token } = await newAppleSession();
  const code = await invite(3);
  const first = await redeem(token, code);
  assertEquals(first.status, 200, JSON.stringify(first.body));
  assertEquals(first.body, await show(token));
  assertEquals(first.body.needs_invite, false);
  assertEquals(first.body.features.ai, true);
  assertEquals(first.body.models, ["standard", "thorough"]);
  assertEquals([await tierOf(userId), await usesLeft(code)], ["alle", 2]);

  const again = await redeem(token, code.replace("-", "").toLowerCase());
  assertEquals([again.status, await usesLeft(code)], [200, 2], "Antwort verloren, noch einmal gefragt");
  const request = await begin(userId);
  assertEquals(request.ok, true);
  await finish(request.id);
  const [plain] =
    await sql`select count(*) as n from public.redemptions r where r::text ilike ${`%${code}%`}`;
  assertEquals(plain!.n, 0);
});

testApple(
  "Gleichzeitig eingelöst: ein Konto zahlt einmal, die letzte Nutzung bekommt genau eines",
  async () => {
    for (let round = 0; round < 5; round++) {
      const { token } = await newAppleSession();
      const several = await invite(5);
      const same = await Promise.all(Array.from({ length: 4 }, () => redeem(token, several)));
      assertEquals(same.map(({ status }) => status), [200, 200, 200, 200]);
      assertEquals(await usesLeft(several), 4);

      const [a, b] = [await newAppleSession(), await newAppleSession()];
      const last = await invite(1);
      const answers = await Promise.all([redeem(a.token, last), redeem(b.token, last)]);
      assertEquals(answers.map(outcome).sort(), [[200, null], [403, "invite_invalid"]]);
      assertEquals(await usesLeft(last), 0);
      assertEquals([await tierOf(a.userId), await tierOf(b.userId)].sort(), ["alle", "ohne_ki"]);
    }
  },
);

testApple("Eine bessere Stufe bleibt, und der Code behält seine Nutzung", async () => {
  const { userId, token } = await newSession();
  for (const tier of ["ohne_ki", "alle"]) {
    const code = await invite(1, 3600, tier);
    assertEquals(outcome(await redeem(token, code)), [409, "invite_not_needed"], tier);
    assertEquals([await tierOf(userId), await usesLeft(code)], ["alle", 1]);
  }
});

test("Eine von Hand gesenkte Stufe holt sich niemand mit demselben Code zurück", async () => {
  const code = await invite(5);
  const { body } = await reply(signup(code));
  await noteSecrets(body.access_token, body.refresh_token);
  await sql`update public.accounts set tier = 'ohne_ki' where user_id = ${body.user.id}`;
  assertEquals(outcome(await redeem(body.access_token, code)), [403, "invite_invalid"]);
  assertEquals([await tierOf(body.user.id), await usesLeft(code)], ["ohne_ki", 4]);
});

testApple("Raten: Nach 10 falschen Codes am Tag hilft auch der richtige nicht mehr", async () => {
  const { userId, token } = await newAppleSession();
  const wrong = [await invite(1, -1), ...Array.from({ length: 14 }, () => newCode())];
  await noteSecrets(...wrong);
  const answers = (await Promise.all(wrong.map((code) => redeem(token, code)))).map(outcome).map(String)
    .sort();
  assertEquals(answers, [...Array(10).fill("403,invite_invalid"), ...Array(5).fill("429,too_many_attempts")]);

  const code = await invite(1, 2 * 86_400);
  const refused = await redeem(token, code);
  assertEquals(outcome(refused), [429, "too_many_attempts"]);
  assertMatch(refused.body.resets_at, /T2[23]:00:00Z$/);
  assertEquals([await tierOf(userId), await usesLeft(code)], ["ohne_ki", 1]);

  const [next] = await sql`select intern.redeem_invite(${userId}::uuid, ${await hashCode(code)},
    now() + interval '1 day') as r`;
  assertEquals(next!.r, { ok: true });
  assertEquals(await tierOf(userId), "alle");
});

testApple("Einlösen: nur mit Token der App, nicht gesperrt und genau ein Text", async () => {
  const session = await newAppleSession();
  const code = await invite();
  const { token: aiToken } = await connectAi(new App(session));
  assertEquals(outcome(await redeem(aiToken, code)), [401, "unauthorized"]);
  for (const body of ["", "[]", "{}", '{"code":1}', `{"code":"${code}","tier":"alle"}`]) {
    const answer = await reply(callFunction("account/invite", session.token, { method: "POST", body }));
    assertEquals(outcome(answer), [400, "invalid_request"], body.replace(code, "…"));
  }
  const get = await reply(callFunction("account/invite", session.token));
  assertEquals(outcome(get), [405, "method_not_allowed"]);
  await sql`update public.accounts set blocked = true where user_id = ${session.userId}`;
  assertEquals(outcome(await redeem(session.token, code)), [403, "blocked"]);
  assertEquals([await tierOf(session.userId), await usesLeft(code)], ["ohne_ki", 1]);
});

testApple("Ohne Code sagt die KI „Code nötig“, nicht „Kontingent leer“, und bucht nichts", async () => {
  const { userId, token } = await newAppleSession();
  await setSwitch("research", "on");
  for (const body of [chat(), meal(), cards(), research()]) {
    assertEquals(outcome(await reply(send(token, body))), [403, "invite_required"], body.kind);
  }
  await setSwitch("research", "off");
  assertEquals((await begin(userId, { kind: "research" })).code, "invite_required");
  await setSwitch("ai", "off");
  assertEquals((await begin(userId)).code, "ai_off");
  assertEquals(await spendTotal(), 0);
});

testApple("Apple mit einem anonymen Konto verknüpfen: Stufe, Freigaben und Verbindung bleiben", async () => {
  const app = await App.signedIn();
  const { userId, token } = app.session;
  assertEquals((await app.put("sleep", example("sleep"))).status, 204);
  const { token: aiToken, id } = await connectAi(app);
  const before = await show(token);
  const users = await userCount();

  const [sub, email] = [newSub(), await newEmail()];
  const linked = await appleLogin({ sub, email, link: token });
  assertEquals([linked.status, linked.body.user?.id], [200, userId], JSON.stringify(linked.body));
  assertEquals(await userCount(), users);
  assertEquals(await show(linked.body.access_token), { ...before, apple: true });
  const [user] = await sql`select is_anonymous, email from auth.users where id = ${userId}`;
  assertEquals({ ...user }, { is_anonymous: false, email: null });
  assertEquals(await foundInAuth(email), []);

  assertEquals((await app.connections()).map((connection) => connection.id), [id]);
  assertEquals((await callTool(aiToken, "get_overview")).isError, false);
  assertEquals((await newAppleSession({ sub })).userId, userId, "Neues iPhone, dasselbe Konto");
});

testApple("Apple gehört schon zu einem anderen Konto: 422, beide bleiben, wie sie sind", async () => {
  const [other, own] = [await newAppleSession(), await newSession()];
  const refused = await appleLogin({ sub: other.sub, link: own.token });
  assertEquals([refused.status, refused.body.error_code], [422, "identity_already_exists"]);
  assertEquals([(await show(own.token)).apple, await tierOf(own.userId)], [false, "alle"]);
  assertEquals([(await show(other.token)).apple, await tierOf(other.userId)], [true, "ohne_ki"]);
});

testApple("Je Konto höchstens ein Apple-Konto", async () => {
  const { userId, token } = await newAppleSession();
  const second = await appleLogin({ link: token });
  assertEquals(second.status, 500);
  const [row] = await sql`select count(*) as n from auth.identities where user_id = ${userId}`;
  assertEquals(row!.n, 1);
});

testApple("Verknüpfen geht nur mit dem Token der App", async () => {
  const app = await App.signedIn();
  const { token: aiToken } = await connectAi(app);
  const before = await userCount();
  assertEquals((await appleLogin({ link: aiToken })).status, 403);
  for (const link of ["falsch", PUBLISHABLE]) {
    const { status } = await appleLogin({ link });
    assert(status >= 400 && status < 500, `Status ${status}`);
  }
  assertEquals(await userCount(), before);
  assertEquals((await show(app.session.token)).apple, false);
});

testApple("Löschen: Das Konto ist weg und Apple hat die Anmeldung widerrufen", async (apple) => {
  const { userId, token, sub } = await newAppleSession();
  const bad = [{}, { authorization_code: "" }, { authorization_code: 1 }, {
    authorization_code: "x",
    fremd: 1,
  }];
  for (const body of bad) {
    assertEquals(outcome(await remove(token, body)), [400, "invalid_request"], JSON.stringify(body));
  }
  assertEquals(await tierOf(userId), "ohne_ki", "Eine falsche Anfrage löscht nichts");

  const { status, body } = await remove(token, { authorization_code: apple.code(sub) });
  assertEquals([status, body], [200, { apple_revoked: true }]);
  assertEquals(apple.revoked.length, 1);
  const [left] = await sql`select (select count(*) from auth.users where id = ${userId})
    + (select count(*) from auth.identities where provider_id = ${sub}) as n`;
  assertEquals(left!.n, 0);
});

testApple("Löschen ohne Widerruf: gelöscht wird trotzdem, und die Antwort sagt es", async (apple) => {
  const cases: [string, (sub: string) => unknown][] = [
    ["ohne Code", () => undefined],
    ["unbekannter Code", () => ({ authorization_code: "GEHEIM-unbekannt" })],
    ["Code eines anderen Apple-Kontos", () => ({ authorization_code: apple.code(newSub()) })],
    ["Apple gestört", (sub) => {
      apple.broken = { path: "/auth/revoke", status: 500 };
      return { authorization_code: apple.code(sub) };
    }],
    ["Apple antwortet nicht", (sub) => {
      apple.broken = { path: "/auth/token", status: "silent" };
      return { authorization_code: apple.code(sub) };
    }],
  ];
  for (const [name, body] of cases) {
    const { userId, token, sub } = await newAppleSession();
    const answer = await remove(token, body(sub));
    assertEquals([answer.status, answer.body], [200, { apple_revoked: false }], name);
    assertEquals(await tierOf(userId), undefined, name);
  }
  assertEquals(apple.revoked, []);
});

testApple("Anonymes Konto löschen: 204 wie bisher, Apple wird nicht gefragt", async (apple) => {
  for (const body of [undefined, { authorization_code: "GEHEIM-unbekannt" }]) {
    const { token } = await newSession();
    assertEquals((await remove(token, body)).status, 204);
  }
  assertEquals(apple.received.filter(({ path }) => path.startsWith("/auth/")), []);
});

testApple(
  "Nach 180 Tagen ohne Kontakt: Neu angemeldet ist es ein neues Konto ohne KI, der Code zählt neu",
  async () => {
    const { userId, token, sub } = await newAppleSession();
    const code = await invite(2);
    assertEquals((await redeem(token, code)).status, 200);
    await sql`update public.accounts set last_seen = intern.berlin_day(now()) - 181 where user_id = ${userId}`;
    await sql`select intern.nightly(now())`;
    assertEquals(outcome(await reply(callFunction("account", token))), [401, "unauthorized"]);

    const back = await newAppleSession({ sub });
    assert(back.userId !== userId);
    assertEquals(await tierOf(back.userId), "ohne_ki");
    assertEquals((await redeem(back.token, code)).status, 200);
    assertEquals(await usesLeft(code), 0);
  },
);

testApple("Wer nur abgleicht, gilt als aktiv", async () => {
  const app = new App(await newAppleSession());
  await app.startSharing();
  const { userId } = app.session;
  await sql`update public.accounts set last_seen = intern.berlin_day(now()) - 181 where user_id = ${userId}`;
  assertEquals((await app.put("sleep", example("sleep"))).status, 204);
  await sql`select intern.nightly(now())`;
  assertEquals(await tierOf(userId), "ohne_ki");
});

test("Höchstens 20 Verbindungen je Konto, getrennte zählen nicht", async () => {
  const app = await App.signedIn();
  const { userId } = app.session;
  await sql`insert into public.connections (user_id, client_id, name, redirect_uri, areas, write_areas)
    select ${userId}, gen_random_uuid(), 'Claude', 'https://claude.ai/api/mcp/auth_callback', '{sleep}', '{}'
    from generate_series(1, 20)`;
  const start = () => app.call("connect/pairings", { method: "POST" });
  assertEquals(outcome(await start()), [409, "too_many_connections"]);
  const [one] = await app.connections();
  assertEquals((await app.disconnect(one!.id)).status, 204);
  await app.code();
});
