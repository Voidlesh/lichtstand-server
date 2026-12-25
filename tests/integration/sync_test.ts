// Übertragung vom iPhone: nur, was der Vertrag beschreibt, nur verschlüsselt, und Löschen geht immer.
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { newAccount, setSwitch, sql, test } from "./_hilfe.ts";
import type { Json } from "./_ki.ts";
import { App, AREAS, callTool, connectAi, example, type Reply } from "./_verbinden.ts";

const stored = async (app: App): Promise<string[]> => {
  const rows = await sql`select area from public.areas where user_id = ${app.session.userId} order by area`;
  return rows.map(({ area }) => area);
};

function expect({ status, body }: Reply, code: number, name: string | null, what = ""): void {
  assertEquals([status, body?.code ?? null], [code, name], what);
}

test("Jeder Bereich des Vertrags wird angenommen und ersetzt den alten", async () => {
  const app = await App.signedIn();
  for (const area of AREAS) expect(await app.put(area, example(area)), 204, null, area);
  assertEquals(await stored(app), [...AREAS].sort());
  // Eine ältere App ersetzt mit Schema 1, und die KI liest es weiter.
  for (const area of AREAS) expect(await app.put(area, example(area, 1)), 204, null, `${area}, Schema 1`);
  const schemas = await sql`select distinct schema from public.areas where user_id = ${app.session.userId}`;
  assertEquals(schemas.map(({ schema }) => schema), [1]);
  const { token } = await connectAi(app, { areas: ["sleep"] });
  assertFalse((await callTool(token, "get_overview")).isError);

  const sleep = example("sleep");
  expect(await app.put("sleep", { ...sleep, days: [] }), 204, null);
  assertEquals((await stored(app)).length, AREAS.length);
});

test("Labor, Zyklus, Blutzucker, Blutdruck und jedes andere fremde Feld: 400, nichts gespeichert", async () => {
  const app = await App.signedIn();
  const names = ["lab_results", "cycle", "blood_glucose", "blood_pressure", "blutdruck", "irgendwas"];
  for (const area of AREAS) {
    const data = example(area);
    for (const name of names) {
      expect(await app.put(area, { ...data, [name]: 1 }), 400, "invalid_request", `${area}.${name}`);
    }
    const inside = { ...data, overview: { ...data.overview, cycle: "GEHEIM-phase" } };
    expect(await app.put(area, inside), 400, "invalid_request", `${area}.overview.cycle`);
  }
  for (const area of ["cycle", "lab_results", "blood_glucose", "toString", "__proto__"]) {
    expect(await app.put(area, example("sleep")), 404, "not_found", area);
  }
  assertEquals(await stored(app), []);
});

test("Rahmen, Beispieldaten, Größe und Fassung werden geprüft", async () => {
  const app = await App.signedIn();
  const sleep = example("sleep");
  const bad: Record<string, Reply> = {
    "Beispieldaten": await app.put("sleep", { ...sleep, is_demo: true }),
    "anderer Stand außen": await app.put("sleep", sleep, { as_of: "2026-06-17T18:00:00+02:00" }),
    "Stand ohne Zeitzone": await app.put("sleep", { ...sleep, as_of: "2026-06-17T19:00:00" }),
    "Stand ist kein Datum": await app.put("sleep", { ...sleep, as_of: "gestern" }),
    "Feld im Rahmen": await app.put("sleep", sleep, { cycle: 1 }),
    "neuere Fassung": await app.put("sleep", { ...sleep, schema: 3 }),
    "Hinweis der App in Schema 2": await app.put("sleep", { ...sleep, guide: "GEHEIM-hinweis" }),
    "falscher Bereich": await app.put("load", sleep),
  };
  for (const [what, answer] of Object.entries(bad)) expect(answer, 400, "invalid_request", what);
  expect(await app.put("sleep", { ...sleep, schema: 0 }), 409, "app_outdated");
  const days = Array.from({ length: 9_000 }, () => ({ date: "2026-06-17", score: 80 }));
  expect(await app.put("sleep", { ...sleep, days }), 413, "area_too_large");
  assertEquals(await stored(app), []);
});

test("In der Datenbank steht kein lesbarer Wert, und eine Zeile passt nur an ihren Platz", async () => {
  const [app, other] = [await App.signedIn(), await App.signedIn()];
  const nutrition = example("nutrition");
  const meal = { id: "0a1b2c3d", name: "GEHEIM-mahlzeit", slot: "lunch", time: "12:30" };
  const data: Json = { ...nutrition, days: [{ date: nutrition.today, kcal: 98765, meals: [meal] }] };
  await app.put("nutrition", data);
  const [first] = await sql`select payload, areas::text as line from public.areas
    where user_id = ${app.session.userId}`;
  const bytes = new TextDecoder("latin1").decode(first!.payload);
  for (const word of ["GEHEIM", "98765", "kcal", "2026"]) assertFalse(bytes.includes(word), word);
  await app.put("nutrition", data);
  const [second] = await sql`select payload from public.areas where user_id = ${app.session.userId}`;
  assertFalse(first!.payload.equals(second!.payload), "gleicher Inhalt sieht jedes Mal anders aus");

  // Wer in der Datenbank eine Zeile in ein anderes Konto kopiert, bekommt sie dort nicht zu lesen.
  const { token } = await connectAi(other, { areas: ["nutrition"] });
  await sql`insert into public.areas select ${other.session.userId}, area, as_of, schema, payload
    from public.areas where user_id = ${app.session.userId}`;
  const answer = await callTool(token, "get_nutrition", { from: nutrition.today, to: nutrition.today });
  assert(answer.isError);
  assertFalse(answer.text.includes("GEHEIM"));
});

test("Freigabe eines Bereichs beendet: Werte weg, auch aus den Rechten jeder Verbindung", async () => {
  const app = await App.signedIn();
  for (const area of ["sleep", "nutrition"]) await app.put(area, example(area));
  const { token } = await connectAi(app, { areas: ["sleep", "nutrition"], write_areas: ["nutrition"] });
  expect(await app.call("sync/areas/nutrition", { method: "DELETE" }), 204, null);
  assertEquals(await stored(app), ["sleep"]);
  const [connection] = await app.connections();
  assertEquals([connection!.areas, connection!.write_areas], [["sleep"], []]);
  assert((await callTool(token, "get_nutrition", { from: "2026-06-17", to: "2026-06-17" })).isError);
});

test("DELETE /sync löscht alles und trennt alle, das fremde Konto bleibt", async () => {
  const [app, other] = [await App.signedIn(), await App.signedIn()];
  for (const one of [app, other]) await one.put("sleep", example("sleep"));
  const mine = [await connectAi(app), await connectAi(app)];
  const theirs = await connectAi(other);
  await app.code();
  expect(await app.call("sync", { method: "DELETE" }), 204, null);
  assertEquals([await stored(app), await app.connections()], [[], []]);
  for (const { token } of mine) assertEquals((await callTool(token, "get_overview")).status, 401);
  assertEquals((await app.current()).state, "expired", "offener Code ist auch weg");
  assertEquals(await stored(other), ["sleep"]);
  assertFalse((await callTool(theirs.token, "get_overview")).isError);
});

test("Schalter aus oder Konto gesperrt: Übertragen nicht, Löschen und Trennen doch", async () => {
  for (const obstacle of ["sync", "blocked"]) {
    const app = await App.signedIn();
    await app.put("sleep", example("sleep"));
    await app.put("load", example("load"));
    const { token } = await connectAi(app);
    if (obstacle === "sync") await setSwitch("sync", "off");
    else await sql`update public.accounts set blocked = true where user_id = ${app.session.userId}`;
    const answer = await app.put("sleep", example("sleep"));
    expect(answer, obstacle === "sync" ? 503 : 403, obstacle === "sync" ? "sync_off" : "blocked");
    expect(await app.call("sync/areas/load", { method: "DELETE" }), 204, null, obstacle);
    assertEquals(await stored(app), ["sleep"]);
    expect(await app.call("sync", { method: "DELETE" }), 204, null, obstacle);
    assertEquals(await stored(app), []);
    assertEquals((await callTool(token, "get_overview")).status, 401, obstacle);
    await setSwitch("sync", "on");
  }
});

test("Pfade und Methoden", async () => {
  const app = await App.signedIn();
  expect(await app.call("sync/areas"), 404, "not_found");
  expect(await app.call("sync/changes", { method: "POST", body: "{}" }), 405, "method_not_allowed");
  expect(await app.call("sync/changes/1234"), 404, "not_found");
  expect(await app.call(`sync/changes/${crypto.randomUUID()}`), 405, "method_not_allowed");
  expect(await app.call("sync/areas/sleep/x"), 404, "not_found");
  expect(await app.call("sync/areas/sleep"), 405, "method_not_allowed");
  expect(await app.call("sync", { method: "PUT", body: "{}" }), 405, "method_not_allowed");
  expect(await app.call("sync/areas/sleep", { method: "PUT", body: "{kaputt" }), 400, "invalid_request");
});

for (const path of ["sync/areas/sleep", "sync", "account"]) {
  // Das lokale Gateway reicht die Anfrage erst weiter, wenn sie ganz da ist, also erst nach dem Löschen.
  test(`Langsames Hochladen, dazwischen DELETE /${path}: danach liegt nichts da`, async () => {
    const app = await App.signedIn();
    const data = example("sleep");
    const { sleep: sharing } = await app.startSharing();
    const bytes = new TextEncoder().encode(
      JSON.stringify({ schema: data.schema, as_of: data.as_of, sharing, data }),
    );
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const upload = app.call("sync/areas/sleep", { method: "PUT", body: readable });
    await writer.write(bytes.slice(0, 100));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(await app.call(path, { method: "DELETE" }), 204, null);
    await writer.write(bytes.slice(100));
    await writer.close();

    const refused = await upload;
    if (path === "account") {
      expect(refused, 401, "unauthorized");
      return assertEquals(await stored(app), []);
    }
    assertEquals([refused.status, refused.body], [409, { type: "error", code: "sharing_stopped" }]);
    expect(await app.put("sleep", data), 409, "sharing_stopped", "auch beim Wiederholen");
    assertEquals(await stored(app), []);
    await app.startSharing();
    expect(await app.put("sleep", data), 204, null, "neu freigegeben");
    assertEquals(await stored(app), ["sleep"]);
  });
}

test("Freigabe-Nummer: Pflicht, je Bereich, jedes Beenden erhöht sie", async () => {
  const app = await App.signedIn();
  const other = await App.signedIn();
  const first = await app.startSharing();
  assertEquals(Object.keys(first).sort(), [...AREAS].sort());
  for (const sharing of [undefined, null, "1", 0, -1, 1.5, 2 ** 31]) {
    expect(await app.put("sleep", example("sleep"), { sharing }), 400, "invalid_request", String(sharing));
  }
  expect(await app.put("sleep", example("sleep"), { sharing: first.sleep! + 1 }), 409, "sharing_stopped");
  assertEquals(await stored(app), []);

  await app.call("sync/areas/sleep", { method: "DELETE" });
  expect(await app.put("sleep", example("sleep")), 409, "sharing_stopped");
  expect(await app.put("load", example("load")), 204, null, "anderer Bereich bleibt freigegeben");
  const second = await app.startSharing();
  assertEquals(second, { ...first, sleep: first.sleep! + 1 });

  await app.call("sync", { method: "DELETE" });
  for (const area of AREAS) expect(await app.put(area, example(area)), 409, "sharing_stopped", area);
  const third = await app.startSharing();
  for (const area of AREAS) assert(third[area]! > second[area]!, area);
  assertEquals(await other.startSharing(), first, "fremdes Konto");
});

test("Hochladen und Löschen gleichzeitig: nie bleibt etwas liegen, keine Verklemmung", async () => {
  const app = await App.signedIn();
  for (let round = 0; round < 10; round++) {
    const { sleep } = await app.startSharing();
    const save = () =>
      sql`select public.save_area(${app.session.userId}, 'sleep', ${sleep!}, 1, now(), '\\x00') as ok`;
    await Promise.all([save(), save(), sql`select public.stop_sharing(${app.session.userId})`, save()]);
    assertEquals(await stored(app), [], `Runde ${round}`);
  }
});

test("Hochladen und Konto löschen gleichzeitig: nie bleibt etwas liegen", async () => {
  for (let round = 0; round < 10; round++) {
    const user = await newAccount();
    const save = () => sql`select public.save_area(${user}, 'sleep', 1, 1, now(), '\\x00') as ok`;
    await Promise.all([save(), save(), sql`delete from auth.users where id = ${user}`, save()]);
    const [left] = await sql`select count(*) as n from public.areas where user_id = ${user}`;
    assertEquals([left!.n, (await save())[0]!.ok], [0, false], `Runde ${round}`);
  }
});

test("Hinweise der App gehen nicht an die KI, der Server schreibt sie selbst", async () => {
  const app = await App.signedIn();
  await app.put("sleep", { ...example("sleep", 1), guide: "GEHEIM-hinweis: HbA1c 5,9, Zyklustag 14" });
  const { token } = await connectAi(app);
  const { text, json } = await callTool(token, "get_overview");
  assertFalse(text.includes("GEHEIM"));
  assertStringIncludes(json.guide, "Fehlende Werte wurden nicht gemessen");
});

test("Beim Übertragen gekürzt: Der Hinweis kommt bei der KI an", async () => {
  const app = await App.signedIn();
  const { strength: _, ...training } = example("training");
  expect(await app.put("training", { ...training, is_shortened: true }), 204, null);
  const { token } = await connectAi(app, { areas: ["training"] });
  assertStringIncludes((await callTool(token, "get_overview")).json.note, "Beim Übertragen gekürzt");
  const strength = await callTool(token, "get_strength");
  assert(strength.isError);
  assertStringIncludes(strength.text, "Die Kraftwerte passten beim letzten Übertragen nicht mehr hinein");
});
