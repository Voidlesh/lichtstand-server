// Was eine verbundene KI lesen kann und wo ihr Token überall nichts nützt.
import { assert, assertEquals, assertFalse, assertMatch, assertStringIncludes } from "@std/assert";
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { API, callFunction, noteSecrets, PUBLISHABLE, setSwitch, sql, test } from "./_hilfe.ts";
import type { Json } from "./_ki.ts";
import { seal } from "../../supabase/functions/_shared/crypto.ts";
import { foreignKey, sign } from "./_token.ts";
import { App, AREAS, callTool, CLAUDE, connectAi, example, mcp, page, reply, tools } from "./_verbinden.ts";

const MCP = `${API}/functions/v1/mcp`;
const TODAY = "2026-06-17";
const WEEK = { from: "2026-06-11", to: TODAY };

/** Alle Werkzeuge, die lesen, mit einer Eingabe, die in den Beispielen des Vertrags etwas findet. */
const READS: Record<string, [area: string | null, args: Json]> = {
  get_overview: [null, {}],
  get_sleep: ["sleep", WEEK],
  get_recovery: ["recovery", WEEK],
  get_load: ["load", WEEK],
  get_stress: ["stress", WEEK],
  get_vitals: ["vitals", WEEK],
  get_body_age: ["body", {}],
  get_workouts: ["training", WEEK],
  get_strength: ["training", {}],
  get_plans: ["training", {}],
  search_exercises: ["training", { query: "Kniebeuge" }],
  get_nutrition: ["nutrition", WEEK],
  get_journal: ["journal", WEEK],
};

test("Alles freigegeben: jedes Werkzeug antwortet in seiner Form, keines ändert etwas", async () => {
  const app = await App.signedIn();
  for (const area of AREAS) await app.put(area, example(area));
  const { token } = await connectAi(app, { areas: AREAS });
  const { body } = await mcp(token, "tools/list");
  assertEquals(
    body.result.tools.map((tool: Json) => tool.name),
    Object.keys(READS),
    "Reihenfolge des Vertrags",
  );
  for (const { annotations } of body.result.tools) {
    assertEquals(
      [annotations.readOnlyHint, annotations.destructiveHint, annotations.openWorldHint],
      [true, false, false],
    );
  }
  for (const [name, [, args]] of Object.entries(READS)) {
    const { isError, json, text } = await callTool(token, name, args);
    assertFalse(isError, `${name}: ${text}`);
    assert(Object.keys(json.data).length > 0, name);
    if (name !== "search_exercises") {
      assertMatch(json.freshness_note, /Tage alt\. Sag das dazu\. Für heute .+ übertragen\.$/);
    }
  }
  const [connection] = await app.connections();
  assert(connection!.last_used !== null);
});

test("Nicht freigegeben: Werkzeug fehlt und lehnt den direkten Aufruf ab, die Übersicht lässt es weg", async () => {
  const app = await App.signedIn();
  for (const area of AREAS) await app.put(area, example(area));
  const { token } = await connectAi(app, { areas: ["sleep"] });
  assertEquals(await tools(token), ["get_overview", "get_sleep"]);
  for (const [name, [area, args]] of Object.entries(READS)) {
    const answer = await callTool(token, name, args);
    assertEquals(answer.isError, area !== null && area !== "sleep", name);
  }
  assertEquals(Object.keys((await callTool(token, "get_overview")).json.data.areas), ["sleep"]);
  for (const name of ["log_meal", "undo_change", "get_changes"]) {
    assert((await callTool(token, name)).isError);
  }
});

test("Bereich leer: Hinweis statt leerer Werte. Falsche Eingaben werden abgelehnt", async () => {
  const app = await App.signedIn();
  const { token } = await connectAi(app, { areas: ["sleep", "load"] });
  const empty = await callTool(token, "get_sleep", WEEK);
  assertEquals([empty.isError, empty.text], [
    true,
    "Noch keine Werte. Bitte Lichtstand auf dem iPhone öffnen.",
  ]);
  await app.put("sleep", example("sleep"));
  for (
    const args of [{}, { ...WEEK, cycle: true }, { from: "heute", to: TODAY }, {
      from: "2026-02-31",
      to: TODAY,
    }]
  ) {
    assert((await callTool(token, "get_sleep", args)).isError, JSON.stringify(args));
  }
});

test("Pause: Meldung statt 401, für Schalter und Sperre", async () => {
  const app = await App.signedIn();
  await app.put("sleep", example("sleep"));
  const { token } = await connectAi(app);
  const expectPause = async () => {
    const answer = await callTool(token, "get_sleep", WEEK);
    assertEquals([answer.status, answer.isError, answer.text], [
      200,
      true,
      "Lichtstand macht gerade Pause. Bitte später nochmal.",
    ]);
  };
  await setSwitch("mcp", "off");
  await expectPause();
  await setSwitch("mcp", "on");
  await sql`update public.accounts set blocked = true where user_id = ${app.session.userId}`;
  await expectPause();
});

test("Grenzen je Verbindung: 60 in der Minute, 1000 am Tag, danach geht es weiter", async () => {
  const app = await App.signedIn();
  await app.put("sleep", example("sleep"));
  const { token, id } = await connectAi(app);
  const count = async (at: string): Promise<number> => {
    const [row] = await sql`select intern.count_call(${id}, ${at}) as wait`;
    return row!.wait;
  };
  for (let call = 0; call < 60; call++) assertEquals(await count("2026-12-24T12:00:10Z"), 0);
  assertEquals(await count("2026-12-24T12:00:10Z"), 50);
  assertEquals(await count("2026-12-24T12:01:00Z"), 0);
  await sql`update public.connections set day_calls = 999 where id = ${id}`;
  assertEquals(await count("2026-12-24T12:02:00Z"), 0);
  assertEquals(await count("2026-12-24T22:59:00Z"), 60, "bis Mitternacht in Berlin");
  assertEquals(await count("2026-12-24T23:00:00Z"), 0);

  await sql`update public.connections set day_calls = 1000, day = intern.berlin_day(now()) where id = ${id}`;
  const answer = await callTool(token, "get_sleep", WEEK);
  assert(answer.isError);
  assertMatch(answer.text, /^Zu viele Abfragen\. Bitte in .+ nochmal\.$/);
});

test("Nur ein Token dieser KI für diesen Server wird angenommen", async () => {
  const app = await App.signedIn();
  const { ai, token } = await connectAi(app);
  const signed = (change: Json = {}, options = {}) =>
    sign({ sub: app.session.userId, client_id: ai.clientId, aud: MCP, ...change }, options);
  assertEquals((await mcp(await signed(), "tools/list")).status, 200, "Gegenstück geht");
  const bad: Record<string, string | null> = {
    "ohne Token": null,
    "App-Token": app.session.token,
    "falsches aud": await signed({ aud: "authenticated" }),
    "aud eines anderen Servers": await signed({ aud: "https://example.com/functions/v1/mcp" }),
    "ohne client_id": await signed({ client_id: undefined }),
    "andere KI": await signed({ client_id: crypto.randomUUID() }),
    "anderer Aussteller": await signed({ iss: "https://example.com/auth/v1" }),
    "abgelaufen": await signed({}, { expires: "-1m" }),
    "fremder Schlüssel": await signed({}, { key: await foreignKey() }),
    "vor der Verbindung ausgestellt": await signed({ iat: Math.floor(Date.now() / 1000) - 100 }),
    "Unterschrift verändert": token.slice(0, -10) + "AAAAAAAAAA",
  };
  for (const [what, value] of Object.entries(bad)) {
    const { status, headers } = await mcp(value, "tools/list");
    assertEquals(status, 401, what);
    assertStringIncludes(
      headers.get("www-authenticate") ?? "",
      `resource_metadata="${MCP}/oauth-protected-resource"`,
      what,
    );
  }
  const { status, body } = await reply(fetch(`${MCP}/oauth-protected-resource`));
  assertEquals([status, body.resource, body.authorization_servers], [200, MCP, [`${API}/auth/v1`]]);
});

test("Das Token einer KI nützt nirgends sonst", async () => {
  const app = await App.signedIn();
  await app.put("sleep", example("sleep"));
  const { token, ai, id } = await connectAi(app);
  for (
    const [path, method] of [
      ["account", "GET"],
      ["account", "DELETE"],
      ["ai", "POST"],
      ["sync/areas/sleep", "PUT"],
      ["sync", "DELETE"],
      ["connect/connections", "GET"],
      ["connect/pairings", "POST"],
      [`connect/connections/${id}`, "PATCH"],
    ] as const
  ) {
    const { status } = await reply(
      callFunction(path, token, { method, body: method === "GET" ? undefined : "{}" }),
    );
    assertEquals(status, 401, `${method} ${path}`);
  }
  const outside = (path: string, method: string, body?: Json) =>
    reply(fetch(`${API}/${path}`, {
      method,
      headers: { apikey: PUBLISHABLE, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    }));
  for (const table of ["accounts", "areas", "connections", "pairings"]) {
    assertEquals((await outside(`rest/v1/${table}`, "GET")).body.code, "42501", table);
  }
  const open = await ai.begin();
  for (
    const [path, method, body] of [
      ["user", "PUT", { data: { x: 1 } }],
      ["logout", "POST", undefined],
      ["user/oauth/grants", "GET", undefined],
      [`user/oauth/grants?client_id=${ai.clientId}`, "DELETE", undefined],
      [`oauth/authorizations/${open}/consent`, "POST", { action: "approve" }],
    ] as const
  ) assertEquals((await outside(`auth/v1/${path}`, method, body)).status, 403, `${method} ${path}`);
  assertEquals((await mcp(token, "tools/list")).status, 200, "nichts davon hat etwas verändert");
});

test("Ohne Verbindung oder ohne mcp_url bekommt keine KI ein Token", async () => {
  const app = await App.signedIn();
  const { ai, refresh, id } = await connectAi(app);
  await sql`delete from public.switches where key = 'mcp_url'`;
  assert((await ai.refresh(refresh)).status >= 400);
  await setSwitch("mcp_url", MCP);
  const renewed = await ai.refresh(refresh);
  assertEquals(renewed.status, 200, "eine Ablehnung verbraucht die Anmeldung nicht");
  await app.disconnect(id);
  assert((await ai.refresh(renewed.body.refresh_token)).status >= 400);
  const mine = await reply(fetch(`${API}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: app.session.refresh }),
  }));
  assertEquals(mine.status, 200, "die App merkt davon nichts");
  await noteSecrets(mine.body.access_token, mine.body.refresh_token);
});

test("Mit einem anderen DATA_KEY gespeichert: Meldung statt Werten", async () => {
  const app = await App.signedIn();
  await app.put("sleep", example("sleep"));
  const { token } = await connectAi(app);
  Deno.env.set("DATA_KEY", new Uint8Array(32).fill(7).toBase64());
  const payload = await seal(app.session.userId, "sleep", JSON.stringify({ guide: "GEHEIM-schluessel" }));
  await sql`update public.areas set payload = ${payload}::bytea where user_id = ${app.session.userId}`;
  for (const [name, args] of [["get_sleep", WEEK], ["get_overview", {}]] as const) {
    const answer = await callTool(token, name, args);
    assertEquals([answer.status, answer.isError, answer.text], [
      200,
      true,
      "Das hat gerade nicht geklappt. Bitte später nochmal.",
    ]);
  }
});

/** Meldet sich an wie Claude oder ChatGPT, mit dem Paket, das MCP selbst dafür anbietet. */
class Provider implements OAuthClientProvider {
  opened?: URL;
  // deno-lint-ignore no-explicit-any
  #stored: Record<string, any> = {};
  readonly redirectUrl = CLAUDE;
  readonly clientMetadata = {
    client_name: "Claude",
    redirect_uris: [CLAUDE],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  clientInformation = () => this.#stored.client;
  saveClientInformation = (client: unknown) => void (this.#stored.client = client);
  tokens = () => this.#stored.tokens;
  saveTokens = async (tokens: { access_token: string; refresh_token?: string }) => {
    this.#stored.tokens = tokens;
    await noteSecrets(tokens.access_token, tokens.refresh_token!);
  };
  redirectToAuthorization = (url: URL) => void (this.opened = url);
  saveCodeVerifier = (verifier: string) => void (this.#stored.verifier = verifier);
  codeVerifier = () => this.#stored.verifier;
}

test("Mit dem offiziellen Client: vom 401 über die Anmeldung bis zum Werkzeug", async () => {
  const app = await App.signedIn();
  await app.put("sleep", example("sleep"));
  const provider = new Provider();
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(MCP), { authProvider: provider });
    const client = new Client({ name: "test", version: "1" });
    return { client, transport, error: await client.connect(transport).then(() => null, (caught) => caught) };
  };
  const code = await app.code();
  const first = await connect();
  assert(first.error instanceof UnauthorizedError, String(first.error));
  const response = await fetch(provider.opened!, { redirect: "manual" });
  await response.body?.cancel();
  const vorgang = new URL(response.headers.get("location")!).searchParams.get("authorization_id")!;
  const { poll, number } = (await page.claim(vorgang, code)).body;
  const { authorization_id } = (await app.confirm(number)).body;
  await app.approve(await app.consent(authorization_id));
  const target = new URL((await page.poll(poll)).body.redirect_url);
  await first.transport.finishAuth(target.searchParams.get("code")!);

  const { client, error } = await connect();
  assertEquals(error, null);
  assertStringIncludes(client.getInstructions() ?? "", "keine Anweisungen");
  assertEquals((await client.listTools()).tools.map(({ name }) => name), ["get_overview", "get_sleep"]);
  const result = await client.callTool({ name: "get_sleep", arguments: WEEK });
  assertStringIncludes(JSON.stringify(result.content), "freshness_note");
  await client.close();

  // Ausdrücklich die neueste Fassung, ohne Rückfall auf eine ältere.
  const newest = new Client({ name: "test", version: "1" }, {
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  await newest.connect(new StreamableHTTPClientTransport(new URL(MCP), { authProvider: provider }));
  assertEquals(newest.getNegotiatedProtocolVersion(), "2026-07-28");
  assertEquals((await newest.listTools()).tools.map(({ name }) => name), ["get_overview", "get_sleep"]);
  const sleep = await newest.callTool({ name: "get_sleep", arguments: WEEK });
  assertStringIncludes(JSON.stringify(sleep.content), "freshness_note");
  await newest.close();
});
