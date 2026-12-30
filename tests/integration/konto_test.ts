// Function `account`: Antwort, Token-Prüfung, Sperre, Löschen.
import { assertEquals } from "@std/assert";
import type { JWTPayload } from "jose";
import { foreignKey, sign } from "./_token.ts";
import {
  API,
  begin,
  callFunction,
  finish,
  newSession,
  PUBLISHABLE,
  SECRET,
  type Session,
  setSwitch,
  spendTotal,
  sql,
  test,
} from "./_hilfe.ts";
import { AREAS } from "./_verbinden.ts";

const expectError = async (response: Response, status: number, code: string, message?: string) => {
  assertEquals([response.status, await response.json()], [status, { type: "error", code }], message);
};

test("GET /account nennt Umfang, Verbrauch und Fotos und merkt sich den Kontakt", async () => {
  const { userId, token } = await newSession();
  await sql`update public.accounts set last_seen = '2026-01-01' where user_id = ${userId}`;
  const request = await begin(userId, { images: 3 });
  await finish(request.id, { output: 63_000 }); // 0,63 $ von 1,50 $

  const response = await callFunction("account", token);
  const body = await response.json();
  assertEquals(response.status, 200);
  const [expected] = await sql`select intern.resets_at(intern.berlin_day(now())) as resets_at`;
  assertEquals(body, {
    features: { ai: true, sync: true, mcp_read: true, mcp_write: true },
    models: ["standard", "thorough"],
    quota: { used: 0.42, resets_at: expected!.resets_at },
    photos_left: 27,
    needs_invite: false,
    apple: false,
    sharing: Object.fromEntries(AREAS.map((area) => [area, 1])),
  });
  const [seen] =
    await sql`select last_seen >= current_date - 1 as ok from public.accounts where user_id = ${userId}`;
  assertEquals(seen!.ok, true);
});

test("features sind Stufe und Schalter zusammen, used geht nie über 1", async () => {
  const { userId, token } = await newSession();
  await setSwitch("ai", "off");
  await setSwitch("mcp", "off");
  await sql`insert into public.requests (user_id, at, kind, model, state, day, cost_microusd)
    values (${userId}, now(), 'chat', 'claude-sonnet-5-6', 'done', intern.berlin_day(now()), 1700000)`;
  const body = await (await callFunction("account", token)).json();
  assertEquals(body.features, { ai: false, sync: true, mcp_read: false, mcp_write: false });
  assertEquals(body.quota.used, 1);
});

test("Nur ein echtes Token der App wird angenommen", async () => {
  const { userId, token } = await newSession();
  const signed = (change: JWTPayload = {}, options = {}) => sign({ sub: userId, ...change }, options);

  const good = await callFunction("account", await signed());
  await good.body?.cancel();
  assertEquals(good.status, 200, "Gegenstück: selbst unterschriebenes, richtiges Token geht");

  const bad: Record<string, string | null> = {
    "ohne Token": null,
    "publishable Key": PUBLISHABLE,
    "Secret Key": SECRET,
    "kein JWT": "abc",
    "Unterschrift verändert": token.slice(0, -10) + "AAAAAAAAAA",
    "fremder Schlüssel": await signed({}, { key: await foreignKey() }),
    "abgelaufen": await signed({}, { expires: "-1m" }),
    "anderer Aussteller": await signed({ iss: "https://example.com/auth/v1" }),
    "anderer Empfänger": await signed({ aud: `${API}/functions/v1/mcp` }),
    "Token einer fremden KI": await signed({ client_id: crypto.randomUUID() }),
    "Konto gibt es nicht": await signed({ sub: crypto.randomUUID() }),
  };
  for (const [name, value] of Object.entries(bad)) {
    for (const method of ["GET", "DELETE"]) {
      await expectError(
        await callFunction("account", value, { method }),
        401,
        "unauthorized",
        `${method} ${name}`,
      );
    }
  }
  const [left] = await sql`select count(*) as n from public.accounts where user_id = ${userId}`;
  assertEquals(left!.n, 1);
});

test("Gesperrtes Konto: Lesen 403, Löschen geht trotzdem", async () => {
  const { userId, token } = await newSession();
  await sql`update public.accounts set blocked = true where user_id = ${userId}`;
  await expectError(await callFunction("account", token), 403, "blocked");
  assertEquals((await callFunction("account", token, { method: "DELETE" })).status, 204);
  assertEquals(await accountRows(userId), 0);
});

const accountRows = async (userId: string): Promise<number> => {
  const [row] = await sql`select (select count(*) from auth.users where id = ${userId})
    + (select count(*) from auth.sessions where user_id = ${userId})
    + (select count(*) from public.accounts where user_id = ${userId})
    + (select count(*) from public.requests where user_id = ${userId}) as n`;
  return row!.n;
};

test("DELETE /account löscht alles außer den Kosten, auch bei ausgeschalteter KI", async () => {
  const session: Session = await newSession();
  const other = await newSession();
  const request = await begin(session.userId);
  await finish(request.id, { output: 1000 });
  await setSwitch("ai", "off");

  assertEquals((await callFunction("account", session.token, { method: "DELETE" })).status, 204);
  assertEquals(await accountRows(session.userId), 0);
  const [cost] = await sql`select user_id, cost_microusd from public.requests where id = ${request.id}`;
  assertEquals({ ...cost }, { user_id: null, cost_microusd: 10_000 });
  assertEquals(await spendTotal(), 10_000);

  // Das alte Token gilt noch bis zu einer Stunde, bewirkt aber nichts mehr.
  await expectError(await callFunction("account", session.token), 401, "unauthorized");
  await expectError(await callFunction("account", session.token, { method: "DELETE" }), 401, "unauthorized");
  const refreshed = await fetch(`${API}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: session.refresh }),
  });
  await refreshed.body?.cancel();
  assertEquals(refreshed.status, 400);
  assertEquals(await accountRows(other.userId) > 0, true, "fremdes Konto bleibt");
});

test("Unbekannter Pfad und falsche Methode", async () => {
  const { token } = await newSession();
  await expectError(await callFunction("account/redeem", token), 404, "not_found");
  await expectError(
    await callFunction("account", token, { method: "POST", body: "{}" }),
    405,
    "method_not_allowed",
  );
});
