// Verbinden einer eigenen KI: der gedachte Weg, jede Ablehnung und die Angriffe aus der README.
import { assert, assertEquals, assertFalse, assertMatch } from "@std/assert";
import { API, setSwitch, sql, test } from "./_hilfe.ts";
import { Ai, App, CLAUDE, connectAi, mcp, PAGE, page, type Reply, reply, tools } from "./_verbinden.ts";

function expect({ status, body }: Reply, code: number, name: string | null, what = ""): void {
  assertEquals([status, body?.code ?? null], [code, name], what);
}

const connectionCount = async (app: App): Promise<number> => (await app.connections()).length;

/** Nichts, womit jemand an Werte käme: keine Verbindung, und die Zustimmung gibt es nicht. */
async function nothingGained(app: App, poll: string | null, what = ""): Promise<void> {
  assertEquals(await connectionCount(app), 0, what);
  const [grants] = await sql`select count(*) as n from auth.oauth_consents
    where user_id = ${app.session.userId}`;
  assertEquals(grants!.n, 0, what);
  if (poll) assertFalse("redirect_url" in (await page.poll(poll)).body, what);
}

test("Der gedachte Weg: Code, Zahl, Erlauben, Token, Werkzeuge", async () => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  const opened = await ai.authorize();
  assertEquals(opened.origin + opened.pathname, `${PAGE}/verbinden`);
  const authorization = opened.searchParams.get("authorization_id")!;

  // Der Code kam zuerst, sonst wäre der Vorgang älter als er.
  const code = await app.code();
  assertMatch(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assertEquals(await app.current(), { state: "open" });
  expect(await page.claim(authorization, code), 409, "started_before");

  const again = await app.code();
  const fresh = await ai.begin();
  const claimed = await page.claim(fresh, again.toLowerCase().replace("-", " "));
  assertEquals(claimed.status, 200);
  assertEquals(Object.keys(claimed.body).sort(), ["number", "poll"]);
  const { number, poll } = claimed.body;
  assert(Number.isInteger(number) && number >= 10 && number <= 99);

  const seen = await app.current();
  assertEquals(seen, { state: "claimed", label: "Claude", client_name: "Claude", address: CLAUDE });
  assertFalse(JSON.stringify(seen).includes(String(number)) || JSON.stringify(seen).includes(fresh));
  assertEquals((await page.poll(poll)).body, { state: "claimed", reason: null });

  const confirmed = await app.confirm(number);
  assertEquals(confirmed.body, { authorization_id: fresh });
  const target = await app.consent(fresh);
  expect(await app.approve(target, ["sleep", "journal"], ["journal"]), 204, null);
  assertEquals((await page.poll(poll)).body, { state: "approved", redirect_url: target });
  assertEquals((await page.poll(poll)).body.redirect_url, target, "falls die erste Antwort verloren ging");
  assertEquals((await app.current()).state, "approved");

  const { body: { access_token } } = await ai.exchange(target);
  assertEquals(await tools(access_token), [
    "get_overview",
    "get_sleep",
    "get_journal",
    "get_changes",
    "set_journal_entry",
    "undo_change",
  ]);
  const [connection] = await app.connections();
  assertEquals(
    [connection!.label, connection!.areas, connection!.write_areas, connection!.last_used],
    ["Claude", ["sleep", "journal"], ["journal"], null],
  );
});

test("Angriff: Link verschickt. Der Vorgang ist älter als der Code", async () => {
  const [victim, attacker] = [await App.signedIn(), await Ai.register()];
  const link = await attacker.begin();
  const code = await victim.code();
  expect(await page.claim(link, code), 409, "started_before");
  assertEquals((await victim.current()).reason, "started_before");
  // Der Code ist verbraucht, auch ein neuer Vorgang des Angreifers hilft nicht.
  expect(await page.claim(await attacker.begin(), code), 409, "used_twice");
  await nothingGained(victim, null);
});

test("Angriff: Link live verschickt. Den Rücksprung sieht nur das Fenster mit poll", async () => {
  const [victim, attacker] = [await App.signedIn(), await Ai.register()];
  const code = await victim.code();
  const link = await attacker.begin();
  const { body: { poll, number } } = await page.claim(link, code);
  const { authorization_id } = (await victim.confirm(number)).body;
  const target = await victim.consent(authorization_id);
  expect(await victim.approve(target), 204, null);
  assert(target.startsWith(`${CLAUDE}?`), "Ziel ist die geprüfte Adresse, nicht der Angreifer");
  // Der Angreifer kennt Code und Vorgang, aber nicht poll.
  expect(await page.claim(link, code), 409, "used_twice");
  for (const guess of [link, code, "0".repeat(64)]) {
    assertEquals((await page.poll(guess)).body, { state: "expired" });
  }
  assertEquals((await page.poll(poll)).body.redirect_url, target);
});

test("Angriff: Code zuerst eingelöst. Ohne die Zahl kommt niemand weiter, beim zweiten Einlösen fliegen beide raus", async () => {
  const [victim, thief, own] = [await App.signedIn(), await Ai.register(), await Ai.register()];
  const code = await victim.code();
  const stolen = await page.claim(await thief.begin(), code);
  assertEquals(stolen.status, 200, "Der Dieb ist schneller");
  expect(await page.claim(await own.begin(), code), 409, "used_twice");
  assertEquals(await victim.current(), {
    state: "denied",
    label: "Claude",
    client_name: "Claude",
    address: CLAUDE,
    reason: "used_twice",
  });
  assertEquals((await page.poll(stolen.body.poll)).body, { state: "denied", reason: "used_twice" });
  expect(
    await victim.confirm(stolen.body.number),
    409,
    "used_twice",
    "auch die richtige Zahl hilft nicht mehr",
  );
  await nothingGained(victim, stolen.body.poll);
});

test("Zweites Einlösen: bis zur bestätigten Zahl ist alles tot, danach nur das zweite", async () => {
  const app = await App.signedIn();
  const claimAgain = async (code: string) => page.claim(await (await Ai.register()).begin(), code);

  let code = await app.code();
  const ai = await Ai.register();
  let claimed = (await page.claim(await ai.begin(), code)).body;
  const { authorization_id } = (await app.confirm(claimed.number)).body;
  const target = await app.consent(authorization_id);
  expect(await claimAgain(code), 409, "used_twice");
  expect(await app.approve(target), 409, "not_ready");
  assertEquals((await page.poll(claimed.poll)).body.state, "denied");
  assertEquals(await connectionCount(app), 0);

  code = await app.code();
  claimed = (await page.claim(await ai.begin(), code)).body;
  const again = (await app.confirm(claimed.number)).body.authorization_id;
  expect(await app.approve(await app.consent(again)), 204, null);
  expect(await claimAgain(code), 409, "used_twice");
  assert("redirect_url" in (await page.poll(claimed.poll)).body, "die fertige Verbindung bleibt");
  assertEquals(await connectionCount(app), 1);
});

test("Angriff: gefälschter Name. Nur ganze Adressen der Liste, und der Dienst kommt aus der Adresse", async () => {
  const good: [string, string][] = [
    [CLAUDE, "Claude"],
    ["https://chatgpt.com/connector/oauth/abc-DEF_123", "ChatGPT"],
    ["https://chatgpt.com/connector_platform_oauth_redirect", "ChatGPT"],
    ["http://localhost:51234/callback", "Programm auf einem Computer"],
    ["http://127.0.0.1:8080/callback", "Programm auf einem Computer"],
    ["http://localhost:6274/oauth/callback", "Programm auf einem Computer"],
  ];
  const bad = [
    "https://boese.example/cb",
    "https://claude.ai/api/mcp/auth_callback2",
    "https://claude.ai/api/mcp/auth_callback/",
    "https://claude.ai/artifacts/auth_callback",
    "https://claude.ai.boese.example/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback?next=https://boese.example",
    "https://chatgpt.com/connector/oauth/",
    "https://chatgpt.com/connector/oauth/abc/def",
    "https://chatgpt.com/connector_platform_oauth_redirect/x",
    "https://chatgpt.com/g/connector_platform_oauth_redirect",
    "http://localhost:51234/callback/x",
    "http://localhost:51234/other",
    "http://localhost:51234/oauth/callback/x",
    "http://localhost:51234/auth/callback",
    "http://127.0.0.1:8080/callback2",
    "https://localhost:51234/callback",
    "http://localhost/callback",
  ];
  const app = await App.signedIn();
  const tryWith = async (address: string, name: string) => {
    const ai = await Ai.register(address, name);
    const code = await app.code();
    return { ai, code, claimed: await page.claim(await ai.begin(), code) };
  };
  for (const [address, label] of good) {
    const { claimed } = await tryWith(address, "Claude");
    assertEquals(claimed.status, 200, address);
    const seen = await app.current();
    assertEquals([seen.label, seen.client_name, seen.address], [label, "Claude", address]);
  }
  for (const address of bad) {
    const { ai, code, claimed } = await tryWith(address, "Claude");
    expect(claimed, 403, "address_not_allowed", address);
    assertEquals((await app.current()).reason, "address_not_allowed");
    expect(await page.claim(await ai.begin(), code), 409, "used_twice", "Code ist verbraucht");
  }
  await nothingGained(app, null);

  await tryWith("http://localhost:4000/callback", "Clau\u202ede\n\t\u200b von  Anthropic");
  assertEquals((await app.current()).client_name, "Clau de von Anthropic");
});

test("Angriff: altes Browserfenster. Abgelaufen, schon benutzt oder ein erfundener Vorgang", async () => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  let code = await app.code();
  const old = await ai.begin();
  await sql`update auth.oauth_authorizations
    set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
    where authorization_id = ${old}`;
  expect(await page.claim(old, code), 410, "request_expired");
  expect(await page.claim("erfunden", code), 410, "request_expired");
  // Der Code gilt noch: Neu starten in der KI reicht.
  const used = await ai.begin();
  const first = (await page.claim(used, code)).body;
  expect(await app.deny(), 204, null);
  assertEquals((await page.poll(first.poll)).body, { state: "denied", reason: "denied" });
  code = await app.code();
  expect(await page.claim(used, code), 409, "started_before");

  // Selbst ein zeitlich passender Vorgang gehört nur zu einem Konto.
  const other = await App.signedIn();
  const [mine, theirs] = [await app.code(), await other.code()];
  const shared = await ai.begin();
  assertEquals((await page.claim(shared, mine)).status, 200);
  expect(await page.claim(shared, theirs), 410, "request_expired");
  await nothingGained(other, null);
});

test("Angriff: nachgebaute Seite. Ein fremder Browser-Ursprung wird abgewiesen", async () => {
  // Reicht ihr Server Code und Zahl weiter, ist das nicht zu erkennen. Dagegen zeigt die App die echte Adresse.
  const app = await App.signedIn();
  const [code, vorgang] = [await app.code(), await (await Ai.register()).begin()];
  const body = { authorization_id: vorgang, code };
  for (const origin of ["https://lichtstand.example", "null", `${PAGE}.boese.example`]) {
    expect(await page.call("claim", body, origin), 400, "invalid_request", origin);
  }
  assertEquals((await page.claim(vorgang, code)).status, 200, "nichts davon hat den Code verbraucht");
});

test("Code: falsch, abgelaufen, ersetzt; ein neuer Code sperrt den eigenen Versuch nicht aus", async () => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  const first = await app.code();
  const authorization = await ai.begin();
  expect(await page.claim(authorization, "AAAA-AAAA"), 404, "code_wrong");
  const second = await app.code();
  expect(await page.claim(authorization, first), 404, "code_wrong", "ersetzt");
  await sql`update public.pairings set expires_at = now() - interval '1 second'
    where user_id = ${app.session.userId}`;
  expect(await page.claim(authorization, second), 410, "code_expired");
  assertEquals((await app.current()).state, "expired");
  const third = await app.code();
  assertEquals((await page.claim(authorization, third)).status, 200, "Vorgang begann nach dem ersten Code");

  await app.code();
  await sql`update public.pairings set started_at = now() - interval '31 minutes'
    where user_id = ${app.session.userId}`;
  const stale = await ai.begin();
  expect(await page.claim(stale, await app.code()), 409, "started_before", "nach 30 Minuten beginnt es neu");
});

test("Zahl: ein Versuch, Tippfehler ohne zwei Ziffern zählen nicht, fremdes Konto kommt nicht heran", async () => {
  const [app, stranger] = [await App.signedIn(), await App.signedIn()];
  const ai = await Ai.register();
  expect(await app.confirm(42), 409, "not_ready");
  const code = await app.code();
  expect(await app.confirm(42), 409, "not_ready", "vor dem Einlösen");
  const { poll, number } = (await page.claim(await ai.begin(), code)).body;
  expect(await stranger.confirm(number), 409, "not_ready");
  for (const wrong of [7, 100, 42.5, "42", null]) {
    expect(await app.confirm(wrong as number), 400, "invalid_request", String(wrong));
  }
  expect(await app.confirm(number === 99 ? 98 : number + 1), 403, "wrong_number");
  expect(await app.confirm(number), 403, "wrong_number", "die richtige kommt zu spät");
  assertEquals((await page.poll(poll)).body, { state: "denied", reason: "wrong_number" });
  await nothingGained(app, poll);
});

test("Erlauben verlangt die Zahl, die geprüfte Adresse mit Code und passende Rechte", async () => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  const { poll, number } = await app.code().then(async (code) =>
    (await page.claim(await ai.begin(), code)).body
  );
  expect(await app.approve(`${CLAUDE}?code=x`), 409, "not_ready", "ohne Zahl");
  const { authorization_id } = (await app.confirm(number)).body;
  const target = await app.consent(authorization_id);
  for (
    const wrong of [
      "https://boese.example/?code=x",
      `${CLAUDE}2?code=x`,
      `${CLAUDE}?error=access_denied`,
      `${CLAUDE}?code=x#y`,
      CLAUDE,
      "javascript:alert(1)",
      `https://claude.ai@boese.example/api/mcp/auth_callback?code=x`,
    ]
  ) expect(await app.approve(wrong), 400, "invalid_request", wrong);
  const rights: [string[], string[]][] = [
    [[], []],
    [["cycle"], []],
    [["sleep", "sleep"], []],
    [["sleep"], ["nutrition"]],
    [["sleep"], ["sleep"]],
    [["toString"], []],
  ];
  for (const [areas, write] of rights) {
    expect(await app.approve(target, areas, write), 400, "invalid_request", `${areas} / ${write}`);
  }
  assertFalse("redirect_url" in (await page.poll(poll)).body);
  expect(await app.approve(target, ["sleep"]), 204, null);
  const [row] = await sql`select redirect from public.pairings where user_id = ${app.session.userId}`;
  assertFalse(new TextDecoder("latin1").decode(row!.redirect).includes("claude.ai"), "verschlüsselt");

  await sql`update public.pairings set expires_at = now() where user_id = ${app.session.userId}`;
  assertEquals((await page.poll(poll)).body, { state: "expired" }, "nach 60 Sekunden weg");
  const [cleared] = await sql`select redirect from public.pairings where user_id = ${app.session.userId}`;
  assertEquals(cleared!.redirect, null);
});

test("Ablehnen: die Seite erfährt es, bei Supabase bleibt nichts zurück", async () => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  const code = await app.code();
  const { poll, number } = (await page.claim(await ai.begin(), code)).body;
  expect(await app.deny(), 204, null);
  assertEquals((await page.poll(poll)).body, { state: "denied", reason: "denied" });
  expect(await app.confirm(number), 409, "denied");
  await nothingGained(app, poll);
});

test("Alte Zustimmung gilt noch: Derselbe Client braucht trotzdem Code und Zahl", async () => {
  const app = await App.signedIn();
  const { ai, id } = await connectAi(app);
  const code = await app.code();
  const { poll, number } = (await page.claim(await ai.begin(), code)).body;
  assertEquals((await page.poll(poll)).body.state, "claimed");
  const { authorization_id } = (await app.confirm(number)).body;
  const target = await app.consent(authorization_id);
  expect(await app.approve(target, ["load"]), 204, null);
  const { status, body } = await ai.exchange((await page.poll(poll)).body.redirect_url);
  assertEquals(status, 200);
  assertEquals(await tools(body.access_token), ["get_overview", "get_load"]);
  const connections = await app.connections();
  assertEquals(connections.map((one) => one.id), [id], "dieselbe Verbindung, keine zweite");
});

test("Rechte ändern und Trennen wirken beim nächsten Aufruf", async () => {
  const [app, stranger] = [await App.signedIn(), await App.signedIn()];
  const { token, id, refresh, ai } = await connectAi(app, { areas: ["sleep", "nutrition"] });
  assertEquals(await tools(token), ["get_overview", "get_sleep", "get_nutrition"]);
  expect(await app.rights(id, ["nutrition"], ["nutrition"]), 204, null);
  const writing = ["get_changes", "log_drink", "log_meal", "undo_change"];
  assertEquals(await tools(token), ["get_overview", "get_nutrition", ...writing]);
  expect(await app.rights(id, ["nutrition"], ["sleep"]), 400, "invalid_request");
  expect(await stranger.rights(id, ["sleep"]), 404, "not_found");
  expect(await stranger.disconnect(id), 204, null);
  assertEquals((await mcp(token, "tools/list")).status, 200, "ein Fremder trennt nichts");

  expect(await app.disconnect(id), 204, null);
  const cut = await mcp(token, "tools/list");
  assertEquals(cut.status, 401, "obwohl das Token noch gilt");
  expect(await app.rights(id, ["sleep"]), 404, "not_found");
  assertEquals(await app.connections(), []);
  assert((await ai.refresh(refresh)).status >= 400, "Erneuern scheitert schon vor dem Widerruf");
  assertEquals((await app.revokeGrant(ai.clientId)).status, 204);
  assert((await ai.refresh(refresh)).status >= 400);
});

test("Trennen und neu verbinden: weder altes Token noch alte Anmeldung leben wieder auf", async () => {
  const app = await App.signedIn();
  const old = await connectAi(app);
  expect(await app.disconnect(old.id), 204, null);
  // Mehr als der Spielraum in set_audience. Die Zustimmung wird hier absichtlich nicht widerrufen.
  await sql`update auth.sessions set created_at = created_at - interval '10 seconds'
    where user_id = ${app.session.userId}`;
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const fresh = await connectAi(app, { ai: old.ai });
  assertEquals((await mcp(old.token, "tools/list")).status, 401);
  assert((await old.ai.refresh(old.refresh)).status >= 400);
  assertEquals((await mcp(fresh.token, "tools/list")).status, 200);
  const renewed = await fresh.ai.refresh(fresh.refresh);
  assertEquals(renewed.status, 200, JSON.stringify(renewed.body));
  assertEquals((await mcp(renewed.body.access_token, "tools/list")).status, 200);
});

test("Schalter mcp aus oder Konto gesperrt: Neues geht nicht, Ansehen, Verkleinern, Ablehnen und Trennen doch", async () => {
  for (const obstacle of ["mcp", "blocked"]) {
    const app = await App.signedIn();
    const { id, token } = await connectAi(app, { areas: ["sleep", "load"] });
    const [ai, code] = [await Ai.register(), await app.code()];
    const waiting = await ai.begin();
    if (obstacle === "mcp") await setSwitch("mcp", "off");
    else await sql`update public.accounts set blocked = true where user_id = ${app.session.userId}`;
    const [status, name]: [number, string] = obstacle === "mcp" ? [503, "mcp_off"] : [403, "blocked"];

    expect(await page.claim(waiting, code), 503, "mcp_off", obstacle);
    expect(await app.call("connect/pairings", { method: "POST" }), status, name);
    expect(await app.confirm(42), status, name);
    expect(await app.approve(`${CLAUDE}?code=x`), status, name);

    assertEquals((await app.current()).state, "open");
    expect(await app.deny(), 204, null);
    assertEquals((await app.current()).state, "denied");
    expect(await app.rights(id, ["sleep"]), 204, null);
    assertEquals(await tools(token), ["get_overview", "get_sleep"]);
    assertEquals(await connectionCount(app), 1);
    expect(await app.disconnect(id), 204, null);
    assertEquals((await mcp(token, "tools/list")).status, 401);
    await setSwitch("mcp", "on");
  }
});

test("Konto gelöscht: Verbindungen, Codes und Werte sind weg, das Token gilt nicht mehr", async () => {
  const app = await App.signedIn();
  const { token } = await connectAi(app);
  await app.code();
  await setSwitch("mcp", "off");
  assertEquals((await app.call("account", { method: "DELETE" })).status, 204);
  const [left] =
    await sql`select (select count(*) from public.connections where user_id = ${app.session.userId})
    + (select count(*) from public.pairings where user_id = ${app.session.userId})
    + (select count(*) from public.areas where user_id = ${app.session.userId}) as n`;
  assertEquals(left!.n, 0);
  assertEquals((await mcp(token, "tools/list")).status, 401);
});

test("Zwei gleichzeitig mit einem Code: nie zwei Vorgänge", async () => {
  const app = await App.signedIn();
  const ais = await Promise.all(Array.from({ length: 4 }, () => Ai.register()));
  for (let round = 0; round < 5; round++) {
    const code = await app.code();
    const started = await Promise.all(ais.map((ai) => ai.begin()));
    const answers = await Promise.all(started.map((id) => page.claim(id, code)));
    assertEquals(answers.filter(({ status }) => status === 200).length, 1);
    assertEquals((await app.current()).reason, "used_twice");
  }
});

test("Gleichzeitig bestätigen, erlauben und abfragen: genau eine Verbindung, überall dieselbe Adresse", async () => {
  const app = await App.signedIn();
  for (let round = 0; round < 3; round++) {
    const ai = await Ai.register();
    const { poll, number } = await app.code().then(async (code) =>
      (await page.claim(await ai.begin(), code)).body
    );
    const confirmed = await Promise.all([1, 2, 3, 4].map(() => app.confirm(number)));
    assertEquals(confirmed.map(({ status }) => status).sort(), [200, 409, 409, 409]);
    const { authorization_id } = confirmed.find(({ status }) => status === 200)!.body;
    const target = await app.consent(authorization_id);
    const [approved, polled] = await Promise.all([
      Promise.all([1, 2, 3, 4].map(() => app.approve(target))),
      Promise.all([1, 2, 3, 4].map(() => page.poll(poll))),
    ]);
    assertEquals(approved.filter(({ status }) => status === 204).length, 1);
    for (const { body } of polled) {
      if (body.state === "approved") assertEquals(body.redirect_url, target);
      else assertEquals(body, { state: "confirmed", reason: null });
    }
    assertEquals((await page.poll(poll)).body.redirect_url, target);
    assertEquals(await connectionCount(app), round + 1);
  }
});

test("Richtige und falsche Zahl gleichzeitig: Danach ist der Vorgang bestätigt oder tot, nie beides", async () => {
  const app = await App.signedIn();
  for (let round = 0; round < 5; round++) {
    const code = await app.code();
    const { number } = (await page.claim(await (await Ai.register()).begin(), code)).body;
    const wrong = number === 99 ? 98 : number + 1;
    const [right, other] = await Promise.all([app.confirm(number), app.confirm(wrong)]);
    const { state } = await app.current();
    if (right.status === 200) assertEquals([other.body.code, state], ["not_ready", "confirmed"]);
    else assertEquals([right.body.code, other.body.code, state], ["wrong_number", "wrong_number", "denied"]);
  }
});

test("Zustimmung von Konto A mit dem Vorgang von Konto B: Keiner kommt an Werte des anderen", async () => {
  const [a, b] = [await App.signedIn(), await App.signedIn()];
  const ai = await Ai.register();
  const code = await b.code();
  const { poll, number } = (await page.claim(await ai.begin(), code)).body;
  const { authorization_id } = (await b.confirm(number)).body;
  const target = await a.consent(authorization_id);
  expect(await a.approve(target ?? `${CLAUDE}?code=x`), 409, "not_ready");
  await nothingGained(b, poll);
  // Selbst wenn B die fremde Zustimmung abliefert, bekommt die KI kein Token: A hat keine Verbindung.
  if (target) {
    await b.approve(target);
    assert((await ai.exchange(target)).status >= 400);
  }
  assertEquals(await connectionCount(a), 0);
});

test("Pfade, Methoden und unbekannte Felder", async () => {
  const app = await App.signedIn();
  expect(await app.call("connect"), 404, "not_found");
  expect(await app.call("connect/toString"), 404, "not_found");
  expect(await app.call("connect/connections/1"), 404, "not_found");
  expect(await app.call("connect/pairings"), 405, "method_not_allowed");
  expect(
    await app.call("connect/confirm", { method: "POST", body: '{"number":42,"x":1}' }),
    400,
    "invalid_request",
  );
  expect(await page.call("claim", { code: "x" }), 400, "invalid_request");
  expect(await page.call("poll", { poll: 1 }), 400, "invalid_request");
  expect(await reply(fetch(`${API}/functions/v1/connect/pairings`, { method: "POST" })), 401, "unauthorized");
});

test("Aufräumen: nie verbundene und lange getrennte Programme verschwinden, die anderen bleiben", async () => {
  const app = await App.signedIn();
  const [unused, fresh, used] = [await Ai.register(), await Ai.register(), await connectAi(app)];
  // Getrennt oder mit dem Konto gelöscht, die Verbindung selbst ist schon weggeräumt.
  const [recent, longAgo, gone] = [await connectAi(app), await connectAi(app), await App.signedIn()];
  const deleted = await connectAi(gone);
  for (const { id } of [recent, longAgo]) await app.disconnect(id);
  await gone.call("account", { method: "DELETE" });
  await sql`update public.used_clients set changed_at = now() - interval '179 days'
    where client_id = ${recent.ai.clientId}`;
  await sql`update public.used_clients set changed_at = now() - interval '181 days'
    where client_id in (${longAgo.ai.clientId}, ${used.ai.clientId})`;
  await sql`delete from public.connections where revoked_at is not null and user_id = ${app.session.userId}`;
  const all = [unused.clientId, ...[used, recent, longAgo, deleted].map(({ ai }) => ai.clientId)];
  await sql`update auth.oauth_clients set created_at = now() - interval '200 days' where id = any(${all})`;
  await app.code();
  const left = async () => {
    const rows = await sql`select id from auth.oauth_clients where deleted_at is null
      and id = any(${[...all, fresh.clientId]})`;
    return rows.map(({ id }) => id).sort();
  };
  const end = Date.now() + 10_000;
  while ((await left()).length > 4 && Date.now() < end) await new Promise((next) => setTimeout(next, 200));
  const staying = [fresh.clientId, used.ai.clientId, recent.ai.clientId, deleted.ai.clientId];
  assertEquals(await left(), staying.sort());
});

test("Nachtlauf: alte Werte, Codes und getrennte Verbindungen gehen, laufende bleiben", async () => {
  const app = await App.signedIn();
  const [gone, stays] = [await connectAi(app), await connectAi(app)];
  await app.disconnect(gone.id);
  const user = app.session.userId;
  await sql`insert into public.areas (user_id, area, as_of, schema, payload, updated_at) values
    (${user}, 'sleep', now(), 1, '', now() - interval '31 days'),
    (${user}, 'load', now(), 1, '', now() - interval '29 days')`;
  await app.code();
  const counts = async (after: string) => {
    await sql`select intern.nightly(now() + ${after}::interval)`;
    const [row] = await sql`select
      (select string_agg(area, ',') from public.areas where user_id = ${user}) as areas,
      (select count(*) from public.pairings where user_id = ${user}) as pairings,
      (select string_agg(id::text, ',') from public.connections where user_id = ${user} and id <> ${stays.id})
        as disconnected,
      (select count(*) from public.connections where id = ${stays.id}) as connected`;
    return { ...row };
  };
  assertEquals(await counts("0"), { areas: "load", pairings: 1, disconnected: gone.id, connected: 1 });
  assertEquals((await counts("2 hours")).pairings, 0);
  assertEquals(await counts("30 days 1 minute"), {
    areas: null,
    pairings: 0,
    disconnected: null,
    connected: 1,
  });
});
