// Function `ai` gegen das nachgestellte Anthropic. Kosten sind von Hand gerechnet, in Mikrodollar.
//
// USAGE bei Sonnet:  2 100 × 2 + 1 000 × 2,50 + 5 000 × 0,10 + 88 × 10 = 4 200 + 2 500 + 500 + 880 = 8 080
// USAGE bei Opus:    2 100 × 4 + 1 000 × 5    + 5 000 × 0,20 + 88 × 20 = 8 400 + 5 000 + 1 000 + 1 760 = 16 160
// USAGE bei Haiku:   2 100 × 0,10 + 1 000 × 0,125 + 5 000 × 0,01 + 88 × 0,50 = 210 + 125 + 50 + 44 = 429
// Abbruch (Sonnet):  7 200 Eingabe + 6 000 × 10 = 67 200
import { assert, assertEquals, assertFalse, assertMatch, assertNotEquals } from "@std/assert";
import { assistantTools, newestContract } from "../../supabase/functions/_shared/catalog.ts";
import { PROMPT_NUMBER } from "../../supabase/functions/ai/prompts.ts";
import { CONTRACTS } from "../../vertrag/fassungen.ts";
import type { Block, FakeAnthropic, Reply } from "../nachgestellt/anthropic.ts";
import { callFunction, newSession, setSwitch, spendTotal, sql, test, until } from "./_hilfe.ts";
import {
  ask,
  assistantMessage,
  cards,
  chat,
  CONTRACT,
  image,
  jpeg,
  type Json,
  meal,
  research,
  say,
  send,
  testAi,
} from "./_ki.ts";

const revisionOf = (contract: number) => `${contract}.${PROMPT_NUMBER}`;
const REVISION = revisionOf(CONTRACT);
const SONNET_COST = 8_080;
const OPUS_COST = 16_160;
const HAIKU_COST = 429;
const ABORT_COST = 67_200;
const RESERVED = 300_000;
const SEARCH_COST = 10_000;
const RESEARCH_RESERVED = 400_000;

const text = (value: string): Block => ({ type: "text", text: value });

const requests = async () =>
  (await sql`select state, cost_microusd as cost from public.requests order by at`)
    .map((row) => [row.state, row.cost]);

/** Die Buchung läuft im Hintergrund, bei Fehlern vor dem Strom erst nach der Antwort. */
async function booked(...rows: [state: string, cost: number][]): Promise<void> {
  const want = JSON.stringify(rows);
  await until(`Buchung ${want}`, async () => JSON.stringify(await requests()) === want, 6).catch(() => {});
  assertEquals(await requests(), rows);
  assertEquals(await spendTotal(), rows.reduce((sum, [, cost]) => sum + cost, 0));
}

const setProfile = (userId: string, id: string) =>
  sql`update public.accounts set anthropic_profile = ${id} where user_id = ${userId}`;

const aborted = (anthropic: FakeAnthropic, call: number) =>
  until("Aufruf bei Anthropic abgebrochen", () => Promise.resolve(anthropic.calls[call]!.aborted), 6);

testAi("Gespräch: Aufruf wie vorgesehen, Strom unverändert, richtig gebucht", async (anthropic) => {
  const { userId, token } = await newSession();
  anthropic.profiles.add("uprof_eigenes");
  await setProfile(userId, "uprof_eigenes");
  const answer = await ask(token, chat());

  assertEquals(anthropic.calls.length, 1);
  assertEquals(anthropic.counts.length, 0, "kurze Fragen werden nicht gezählt");
  const { body, headers } = anthropic.calls[0]!;
  assertEquals(headers.get("anthropic-user-profile-id"), "uprof_eigenes");
  assertEquals(Object.keys(body).sort(), [
    "max_tokens",
    "messages",
    "metadata",
    "model",
    "output_config",
    "stream",
    "system",
    "tools",
  ]);
  assertEquals([body.model, body.max_tokens, body.output_config], ["claude-sonnet-5-6", 6000, {
    effort: "medium",
  }]);
  const toolNames = (list: { name: string }[]) => list.map(({ name }) => name);
  assertEquals(toolNames(body.tools), toolNames(assistantTools(newestContract())));
  assert(body.tools.every((tool: Json) => tool.eager_input_streaming === true));
  assertEquals(body.system.map((block: Json) => block.cache_control), [undefined, { type: "ephemeral" }]);
  assertEquals(body.messages, [{
    role: "user",
    content: [{ ...chat().messages[0].content[0], cache_control: { type: "ephemeral" } }],
  }]);

  assert(answer.text.startsWith(": start\n\n"));
  assertEquals(answer.events.map(({ event }) => event), [
    "message_start",
    "ping",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
    "lichtstand",
  ]);
  const [reset] = await sql`select intern.resets_at(intern.berlin_day(now())) as at`;
  // 8 080 von 1 500 000, auf vier Stellen abgeschnitten.
  assertEquals(answer.last, {
    type: "done",
    revision: REVISION,
    quota: { used: 0.0053, resets_at: reset!.at },
  });
  await booked(["done", SONNET_COST]);
});

testAi("„Gründlich“ nimmt Opus und dessen Preise", async (anthropic) => {
  const { token } = await newSession();
  await ask(token, chat({ model: "thorough" }));
  assertEquals(anthropic.calls[0]!.body.model, "claude-opus-5-6");
  assertFalse(anthropic.calls[0]!.headers.has("anthropic-user-profile-id"), "ohne Profil geht es auch");
  await booked(["done", OPUS_COST]);
});

testAi("Jeder Beispielstrom des Vertrags kommt so an, wie er dort steht", async (anthropic) => {
  const streams = Object.keys(CONTRACTS).map(Number).flatMap((contract) => {
    const folder = new URL(`../../vertrag/${contract}/beispiele/`, import.meta.url);
    const all = [...Deno.readDirSync(folder)].map(({ name }) => name).filter((name) => name.endsWith(".sse"));
    // Eine Recherche reicht nichts durch, ihr Ergebnis baut der Server. Alles andere gehört hierher.
    const names = all.filter((name) => !name.startsWith("recherche-"));
    assert(names.length > 0, `Vertrag ${contract} hat keine Ströme`);
    return names.map((name) => ({ contract, name, url: new URL(name, folder) }));
  });
  // Ohne das, was erst unser Server dazugibt. Diese beiden enden, ohne dass Anthropic etwas dafür sendet.
  for (const { contract, name, url } of streams.filter(({ name }) => !/zeitlimit|abgerissen/.test(name))) {
    const { token } = await newSession();
    const example = await Deno.readTextFile(url);
    const raw = example.replace(/^: start\n\n/, "").replace(/event: lichtstand[^]*$/, "");
    anthropic.replies = [{ raw }];
    const answer = await ask(token, chat({ contract }));
    const same = (stream: string) =>
      stream.trimEnd().replace(/"quota":{"used":[0-9.]+,"resets_at":"[0-9-]+T[0-9:]+Z"}/, "QUOTA")
        .replace('"message":"Overloaded"', '"message":"overloaded_error"');
    // Die App hat die Beispiele mit einer früheren Nummer der Regeln geschrieben.
    const expected = example.replace(/"revision":"[0-9]+\.[0-9]+"/, `"revision":"${revisionOf(contract)}"`);
    assertEquals(same(answer.text), same(expected), `${contract} ${name}`);
  }
});

testAi("Fehler vor dem Strom: richtiger Code, nichts gebucht, kein fremder Text", async (anthropic) => {
  const limit = "You have reached your specified";
  const cases: [Reply, number, string][] = [
    [{ status: 429, type: "rate_limit_error", message: "GEHEIM-1" }, 503, "overloaded"],
    [{ status: 529, type: "overloaded_error", message: "GEHEIM-2" }, 503, "overloaded"],
    [
      {
        status: 429,
        type: "rate_limit_error",
        message: "GEHEIM-3",
        error_code: "enforced_spend_limit_reached",
      },
      503,
      "budget_used",
    ],
    [
      { status: 400, type: "invalid_request_error", message: `${limit} API usage limits. GEHEIM-4` },
      503,
      "budget_used",
    ],
    [
      {
        status: 400,
        type: "invalid_request_error",
        message: `${limit} workspace API usage limits. GEHEIM-5`,
      },
      503,
      "budget_used",
    ],
    [{ status: 400, type: "invalid_request_error", message: "GEHEIM-6" }, 502, "unavailable"],
    [{ status: 401, type: "authentication_error", message: "GEHEIM-7" }, 502, "unavailable"],
    [{ status: 402, type: "billing_error", message: "GEHEIM-8" }, 503, "budget_used"],
    [{ status: 404, type: "GEHEIM-art", message: "GEHEIM-9" }, 502, "unavailable"],
  ];
  const sessions = await Promise.all(cases.map(() => newSession()));
  for (const [index, [reply, status, code]] of cases.entries()) {
    anthropic.replies = [reply];
    const answer = await ask(sessions[index]!.token, chat());
    assertEquals([answer.status, answer.last], [status, { type: "error", code }], JSON.stringify(reply));
  }
  assertEquals(anthropic.calls.length, cases.length, "nichts wird still wiederholt");
  await booked(...cases.map((): [string, number] => ["done", 0]));
});

testAi("Fünf Störungen (500) kosten nichts, nach 504 bleibt die Reservierung", async (anthropic) => {
  const { token } = await newSession();
  anthropic.replies = [
    ...Array(5).fill({ status: 500, type: "api_error", message: "GEHEIM-500" }),
    { status: 504, type: "timeout_error", message: "GEHEIM-504" },
  ];
  for (let i = 0; i < 6; i++) {
    const { status, last } = await ask(token, chat());
    assertEquals([status, last], [502, { type: "error", code: "unavailable" }]);
    // Gebucht wird nach der Antwort. Mit zwei offenen Anfragen käme sonst "busy".
    if (i < 5) await booked(...Array(i + 1).fill(["done", 0]));
  }
  // Kurz warten: Direkt nach der Antwort wäre die Zeile auch dann noch offen, wenn gleich gebucht wird.
  await new Promise((resolve) => setTimeout(resolve, 700));
  await booked(...Array(5).fill(["done", 0]), ["open", RESERVED]);
});

testAi("metadata.user_id: zufällig, je Konto fest, nicht die Kennung des Kontos", async (anthropic) => {
  const [one, two] = await Promise.all([newSession(), newSession()]);
  for (const { token } of [one, one, two]) assertEquals((await ask(token, chat())).last.type, "done");
  const sent = anthropic.calls.map(({ body }) => body.metadata);
  assertMatch(sent[0].user_id, /^[0-9a-f-]{36}$/);
  assertEquals(sent[1], sent[0]);
  assertNotEquals(sent[2], sent[0]);
  const known = JSON.stringify(sent);
  for (const { userId } of [one, two]) assertFalse(known.includes(userId));
});

testAi("Unbekanntes Profil: ohne weiter und neu anlegen, ein bekanntes bleibt", async (anthropic) => {
  const [moved, known] = await Promise.all([newSession(), newSession()]);
  const profile = async (userId: string) =>
    (await sql`select anthropic_profile as id from public.accounts where user_id = ${userId}`)[0]!.id;
  await setProfile(moved.userId, "uprof_andere_organisation");
  assertEquals((await ask(moved.token, chat())).last.type, "done");
  assertEquals(anthropic.calls.map(({ headers }) => headers.get("anthropic-user-profile-id")), [
    "uprof_andere_organisation",
    null,
  ]);
  assertEquals(await profile(moved.userId), null);
  await booked(["done", SONNET_COST]);
  // Auch wenn es schon beim Zählen auffällt.
  await setProfile(moved.userId, "uprof_andere_organisation");
  assertEquals(
    (await ask(moved.token, chat({ messages: [say("Schlaf ".repeat(10_000))] }))).last.type,
    "done",
  );
  assertEquals([anthropic.counts.length, anthropic.calls.length], [2, 3]);
  await (await callFunction("account", moved.token)).body?.cancel();
  await until("neues Profil", async () => await profile(moved.userId) === "uprof_nachgestellt1");

  // Gibt es das Profil noch, ist es vielleicht gesperrt: Dann nie ohne Kennung wiederholen.
  anthropic.profiles.add("uprof_bekannt");
  await setProfile(known.userId, "uprof_bekannt");
  anthropic.replies = [{ status: 400, type: "invalid_request_error", message: "GEHEIM-gesperrt" }];
  assertEquals((await ask(known.token, chat())).last.code, "unavailable");
  assertEquals([anthropic.calls.length, await profile(known.userId)], [4, "uprof_bekannt"]);
});

testAi("Zählen scheitert oder hängt: kein Aufruf, gebucht 0", async (anthropic) => {
  const { token } = await newSession();
  const long = chat({ messages: [say("Schlaf ".repeat(10_000))] });
  anthropic.countReply = { status: 500, type: "api_error" };
  const failed = await ask(token, long);
  assertEquals([failed.status, failed.last.code], [502, "unavailable"]);
  anthropic.countReply = "silent";
  const late = await ask(token, long);
  assertEquals([late.status, late.last.code], [504, "timeout"]);
  assertEquals(anthropic.calls.length, 0);
  await booked(["done", 0], ["done", 0]);
});

testAi("Abriss nach den Endzahlen: Fehler, aber genau gebucht", async (anthropic) => {
  const { token } = await newSession();
  anthropic.replies = [{ content: [text("GEHEIM-fast")], withoutStop: true }];
  assertEquals((await ask(token, chat())).last, { type: "error", code: "unavailable" });
  await booked(["done", SONNET_COST]);
});

testAi("Mahlzeit abgelehnt oder zu lang: kommt durch, ohne Wiederholung", async (anthropic) => {
  for (const stop of ["refusal", "max_tokens"]) {
    const { token } = await newSession();
    anthropic.replies = [{ content: [text("GEHEIM-teil")], stop }];
    const answer = await ask(token, meal());
    const end = answer.events.find(({ event }) => event === "message_delta");
    assertEquals([end!.data.delta.stop_reason, answer.last.type], [stop, "done"]);
  }
  assertEquals(anthropic.calls.length, 2);
  await booked(["done", SONNET_COST], ["done", SONNET_COST]);
});

testAi("Besonderes Ende kommt im Strom an und wird normal gebucht", async (anthropic) => {
  for (const stop of ["refusal", "max_tokens", "schema_enforcement_failed"]) {
    const { token } = await newSession();
    anthropic.replies = [{ content: [text("GEHEIM-antwort")], stop }];
    const answer = await ask(token, chat());
    const end = answer.events.find(({ event }) => event === "message_delta");
    assertEquals([end!.data.delta.stop_reason, answer.last.type], [stop, "done"]);
  }
  assertEquals(anthropic.calls.length, 3, "im Gespräch wiederholt der Server nichts");
  await booked(["done", SONNET_COST], ["done", SONNET_COST], ["done", SONNET_COST]);
});

testAi("Strom bricht mittendrin ab: Code am Ende, Höchstausgabe gebucht", async (anthropic) => {
  const cases: [Reply, string][] = [
    [{ content: [text("GEHEIM-halb")], then: "end" }, "unavailable"],
    [{ content: [text("GEHEIM-halb")], then: "break" }, "unavailable"],
    [{ content: [text("halb")], then: { error: "overloaded_error", message: "GEHEIM-voll" } }, "overloaded"],
    [{ content: [text("halb")], then: { error: "api_error", message: "GEHEIM-voll" } }, "unavailable"],
    [{ content: [text("halb")], then: { error: "GEHEIM-art", message: "GEHEIM-voll" } }, "unavailable"],
  ];
  const sessions = await Promise.all(cases.map(() => newSession()));
  for (const [index, [reply, code]] of cases.entries()) {
    anthropic.replies = [reply];
    const answer = await ask(sessions[index]!.token, chat());
    assertEquals([answer.status, answer.last], [200, { type: "error", code }]);
    assertEquals(answer.events.at(-1)!.event, "lichtstand");
    assertFalse(/GEHEIM-(voll|art)/.test(answer.text), "fremder Fehlertext");
  }
  await booked(...cases.map((): [string, number] => ["done", ABORT_COST]));
});

testAi("App legt auf: Aufruf endet, gemeldete Eingabe und Höchstausgabe gebucht", async (anthropic) => {
  /** Legt auf, sobald `mark` ankam. */
  const hangUpAfter = async (mark: string) => {
    const { token } = await newSession();
    const abort = new AbortController();
    const response = await send(token, chat(), { signal: abort.signal });
    const reader = response.body!.getReader();
    let seen = "";
    while (!seen.includes(mark)) {
      const { value, done } = await reader.read();
      // Am Ende kommt sofort wieder dasselbe: Die Schleife liefe ewig und ließe auch keine Zeitgrenze zu.
      if (done) throw new Error(`Strom endet ohne „${mark}“: ${response.status} ${seen.slice(0, 300)}`);
      seen += new TextDecoder().decode(value);
    }
    abort.abort();
    await reader.read().catch(() => {});
  };
  anthropic.replies = [{ content: [text("GEHEIM-lang")], then: "hang" }];
  await hangUpAfter("text_delta");
  await aborted(anthropic, 0);
  await booked(["done", ABORT_COST]);

  // Vor `message_start`: Der Server wartet kurz auf die Eingabe und bucht mit ihr.
  anthropic.replies = [{ content: [text("GEHEIM-lang")], then: "hang", startAfter: 1_000 }, "pings"];
  await hangUpAfter("ping");
  await aborted(anthropic, 1);
  await booked(["done", ABORT_COST], ["done", ABORT_COST]);

  // Kommt nichts, bleibt die Reservierung, nie werden Nullen gebucht.
  await hangUpAfter("ping");
  await aborted(anthropic, 2);
  await booked(["done", ABORT_COST], ["done", ABORT_COST], ["open", RESERVED]);
});

testAi("Zeitgrenze: im Strom als letztes Ereignis, vorher mit Status", async (anthropic) => {
  const [late, never] = await Promise.all([newSession(), newSession()]);
  anthropic.replies = [{ content: [text("GEHEIM-lang")], then: "hang" }];
  const inStream = await ask(late.token, chat());
  assertEquals([inStream.status, inStream.last], [200, { type: "error", code: "timeout" }]);
  assertFalse(inStream.events.some(({ event }) => event === "error"));
  await aborted(anthropic, 0);
  await booked(["done", ABORT_COST]);

  // Ohne jede Meldung ist unbekannt, was es gekostet hat: Die Reservierung bleibt.
  anthropic.replies = ["silent"];
  const before = await ask(never.token, chat());
  assertEquals([before.status, before.last], [504, { type: "error", code: "timeout" }]);
  await booked(["done", ABORT_COST], ["open", RESERVED]);
});

test("Anthropic nicht erreichbar: Reservierung bleibt stehen", async () => {
  const { token } = await newSession();
  const answer = await ask(token, chat());
  assertEquals([answer.status, answer.last], [502, { type: "error", code: "unavailable" }]);
  await booked(["open", RESERVED]);
});

testAi("Drei Werkzeugrunden gehen Byte für Byte durch", async (anthropic) => {
  const { token } = await newSession();
  // Zeichen, die beim Umwandeln gern verloren gehen.
  const odd = 'GEHEIM-gedanke \u2028 "\\u00e4" ä 𝟙 👩‍👩‍👧 \u0000 \\n </script> 1.0';
  const tool = (id: string, name: string, input: Json): Block => ({ type: "tool_use", id, name, input });
  anthropic.replies = [
    {
      content: [
        { type: "thinking", thinking: odd },
        text("Ich sehe nach."),
        tool("toolu_1", "get_sleep", { from: "2026-06-11", to: "2026-06-17" }),
        tool("toolu_2", "get_recovery", { to: "2026-06-17", from: "2026-06-11" }),
      ],
      stop: "tool_use",
    },
    {
      content: [
        { type: "thinking", thinking: "" },
        { type: "redacted_thinking", data: "R0VIRUlN+/==" },
        tool("toolu_3", "log_drink", { ml: 250.5 }),
      ],
      stop: "tool_use",
    },
    {
      content: [{ type: "thinking", thinking: odd + odd }, tool("toolu_4", "get_overview", {})],
      stop: "tool_use",
    },
    { content: [text("Du hast gut geschlafen.")] },
  ];
  const messages = [say("GEHEIM-frage")];
  let revision: string | undefined;
  for (let round = 0; round < 4; round++) {
    const answer = await ask(token, chat({ messages, ...(revision && { revision }) }));
    assertEquals(answer.last.type, "done", `Runde ${round + 1}: ${JSON.stringify(answer.last)}`);
    revision = answer.last.revision;
    const message = assistantMessage(answer);
    messages.push(message);
    const results = message.content.filter((block: Json) => block.type === "tool_use").map((block: Json) => ({
      type: "tool_result",
      tool_use_id: block.id,
      content: JSON.stringify(
        block.name === "log_drink"
          ? { summary: "GEHEIM-ergebnis", change_id: "0a1b2c3d" }
          : { error: "internal", message: "GEHEIM-ergebnis" },
      ),
    }));
    if (results.length > 0) messages.push({ role: "user", content: results });
  }
  assertEquals(anthropic.calls.length, 4);
  // Was der Server sendet, ist genau der Text der App, bis auf die eine Marke für den Zwischenspeicher.
  const sent = JSON.stringify(anthropic.calls[3]!.body.messages);
  const mark = ',"cache_control":{"type":"ephemeral"}';
  assertEquals(sent.split(mark).length, 2);
  assertEquals(sent.replace(mark, ""), JSON.stringify(messages.slice(0, 7)));
  assertEquals(await spendTotal(), 4 * SONNET_COST);

  // Gegenstück: Ein veränderter Denkblock fällt bei Anthropic auf und wird nicht zu „unavailable“.
  messages[1]!.content[0].thinking += "x";
  const changed = await ask(token, chat({ messages: [...messages, say("Und jetzt?")], revision }));
  assertEquals([changed.status, changed.last], [409, {
    type: "error",
    code: "revision_changed",
    revision: REVISION,
  }]);
  await until("auch das ist mit 0 gebucht", async () => (await requests()).at(-1)![0] === "done");
  assertEquals(await spendTotal(), 4 * SONNET_COST);
});

testAi("Unerlaubtes wird vor dem Aufruf abgelehnt", async (anthropic) => {
  const { token } = await newSession();
  const small = jpeg(800, 600);
  const user = (...content: Json[]) => ({ messages: [{ role: "user", content }] });
  const history = (block: Json) => ({
    messages: [say("a"), { role: "assistant", content: [block] }, say("b")],
  });
  const afterTool = (name: string, content: Json) =>
    chat({
      messages: [
        say("a"),
        { role: "assistant", content: [{ type: "tool_use", id: "t", name, input: {} }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t", content: JSON.stringify(content) }],
        },
      ],
    });
  const logged = { summary: "250 ml Wasser eingetragen", change_id: "0a1b2c3d" };
  const failed = { error: "invalid", message: "Höchstens 92 Tage auf einmal." };
  const overview = { as_of: "2026-06-17T19:00:00+02:00", today: "2026-06-17", is_demo: false, areas: {} };
  const invalid: Record<string, Json> = {
    "eigener System-Text": chat({ system: "GEHEIM-system" }),
    "System-Rolle": chat({ messages: [say("a"), { ...say("b"), role: "system" }, say("c")] }),
    "Sampling": chat({ temperature: 1 }),
    "eigene Werkzeuge": chat({ tools: [] }),
    "fremdes Werkzeug": chat(history({ type: "tool_use", id: "t", name: "bash", input: {} })),
    "Werkzeug nur für fremde KI": chat(
      history({ type: "tool_use", id: "t", name: "get_changes", input: {} }),
    ),
    "eigene Marke": chat(user({ type: "text", text: "a", cache_control: { type: "ephemeral" } })),
    "Dokument": chat(user({ type: "document", source: {} })),
    "viertes Bild": chat(user(...Array(4).fill(image(small)))),
    "Bild mit 1569 Pixeln": chat(user(image(jpeg(1569, 100)))),
    "Bild mit 1,6 MB": chat(user(image(jpeg(800, 600, 1_600_000)))),
    "Bild ist kein JPEG": chat(user(image(btoa("GEHEIM-kein-bild")))),
    "Bild als Adresse": chat(user({ type: "image", source: { type: "url", url: "https://example.com/a" } })),
    "Zyklus im Ergebnis": afterTool("log_drink", { ...logged, cycle: { day: 3 } }),
    "Krankheit im Ergebnis": afterTool("get_overview", {
      ...overview,
      areas: { journal: { entries: [{ date: "2026-06-17", tag_id: "illness", value: 1 }] } },
    }),
    "Ergebnis einer anderen Aktion": afterTool("get_overview", logged),
    "Fehlermeldung mit fremdem Feld": afterTool("log_drink", { ...failed, cycle_day: 3 }),
    "Ergebnis ohne Aufruf": chat(
      user({ type: "tool_result", tool_use_id: "t", content: JSON.stringify(logged) }),
    ),
    "Blutzucker in der Übersicht": chat(
      user(text('Übersicht: {"areas":{"glucose":{}}}'), text("Wie geht es mir?")),
    ),
    "Werkzeugergebnis in der Mahlzeit": meal([{ type: "tool_result", tool_use_id: "t", content: "{}" }]),
    "unbekannte Art": chat({ kind: "research" }),
    "unbekanntes Modell": chat({ model: "claude-opus-5-6" }),
    "unbekannter Ton": chat({ persona: "toString" }),
    "Fassung der Zukunft": chat({ contract: CONTRACT + 1 }),
    "Mahlzeit als Gespräch": { ...meal(), messages: chat(history({ type: "text", text: "a" })).messages },
    "Mahlzeit mit zwei Fotos": meal([image(small), image(small)]),
  };
  for (const [name, body] of Object.entries(invalid)) {
    const { status, last } = await ask(token, body);
    assertEquals([status, last], [400, { type: "error", code: "invalid_request" }], name);
  }
  const long: Record<string, Json> = {
    "7 MB": chat({ messages: [say("a".repeat(7_000_000))] }),
    "161 Nachrichten": chat({ messages: Array(161).fill(say("a")) }),
  };
  for (const [name, body] of Object.entries(long)) {
    const { status, last } = await ask(token, body);
    assertEquals([status, last], [413, { type: "error", code: "conversation_too_long" }], name);
  }
  assertEquals(anthropic.received.length, 0);
  assertEquals(await requests(), []);
  // Gegenstück: genau an der Grenze geht es.
  const answer = await ask(
    token,
    chat(user(image(jpeg(1568, 1568, 1_500_000)), image(small), image(small), text("a"))),
  );
  assertEquals(answer.last.type, "done");
  for (
    const [name, content] of Object.entries({ log_drink: logged, get_sleep: failed, get_overview: overview })
  ) {
    assertEquals((await ask(token, afterTool(name, content))).last.type, "done", name);
  }
});

testAi("Zu viele Token werden gezählt und vor dem Aufruf abgelehnt", async (anthropic) => {
  const { token } = await newSession();
  const cases: Record<string, Json> = {
    "100 000 Token aus Zahlen": chat({ messages: [say("8391 2047 ".repeat(25_000))] }),
    "110 000 Token aus 55 000 seltenen Zeichen": chat({ messages: [say("ꙮ".repeat(55_000))] }),
    "Mahlzeit mit 9 000 Token": meal(say("Reis 25 g ".repeat(3_000)).content),
  };
  for (const [index, [name, body]] of Object.entries(cases).entries()) {
    const { status, last } = await ask(token, body);
    assertEquals([status, last], [413, { type: "error", code: "conversation_too_long" }], name);
    assertEquals(anthropic.counts.length, index + 1, name);
    await booked(...Array(index + 1).fill(["done", 0]));
  }
  assertEquals(anthropic.calls.length, 0);

  // Gegenstück: lang, aber erlaubt.
  assertEquals((await ask(token, chat({ messages: [say("Schlaf ".repeat(10_000))] }))).last.type, "done");
  assertEquals([anthropic.counts.length, anthropic.calls.length], [4, 1]);
});

testAi("Ein altes Bild im Verlauf zählt nicht noch einmal", async () => {
  const { userId, token } = await newSession();
  const photos = async () => {
    const [row] = await sql`select sum(images)::int as n from public.requests where user_id = ${userId}`;
    return row!.n;
  };
  const first = { role: "user", content: [image(jpeg(800, 600)), text("GEHEIM-foto")] };
  const answer = await ask(token, chat({ messages: [first] }));
  assertEquals(await photos(), 1);
  const messages = [first, assistantMessage(answer), say("Und ohne Brot?")];
  assertEquals((await ask(token, chat({ messages }))).last.type, "done");
  assertEquals(await photos(), 1);
});

testAi("Fassung: alt, neu, unlesbar", async (anthropic) => {
  const { token } = await newSession();
  const code = async (change: Json) => {
    const { status, last } = await ask(token, chat(change));
    return [status, last];
  };
  const changed = { type: "error", code: "revision_changed", revision: REVISION };
  assertEquals(await code({ revision: "1.0" }), [409, changed]);
  assertEquals(await code({ revision: "2.1" }), [409, changed]);
  assertEquals(await code({ contract: 0 }), [409, { type: "error", code: "app_outdated" }]);
  assertEquals(await code({ revision: "GEHEIM-1" }), [400, { type: "error", code: "invalid_request" }]);
  assertEquals(anthropic.received.length, 0);
  assertEquals((await ask(token, chat({ revision: REVISION }))).last.type, "done");
});

testAi(
  "Zwei Fassungen nebeneinander, und die App wird mitten im Gespräch aktualisiert",
  async (anthropic) => {
    const { token } = await newSession();
    const night = { from: "2026-06-11", to: "2026-06-17", today: "2026-06-17" };
    anthropic.replies = [{
      content: [
        { type: "thinking", thinking: "GEHEIM-gedanke" },
        { type: "tool_use", id: "toolu_1", name: "get_sleep", input: { from: night.from, to: night.to } },
      ],
      stop: "tool_use",
    }, { content: [text("Gut geschlafen.")] }];
    const old = await ask(token, chat({ contract: 1 }));
    assertEquals([old.last.type, old.last.revision], ["done", revisionOf(1)]);
    const names = (call: number) => anthropic.calls[call]!.body.tools.map(({ name }: Json) => name);
    assertFalse(names(0).includes("remember"));

    const answered = assistantMessage(old);
    const result = { type: "tool_result", tool_use_id: "toolu_1", content: JSON.stringify(night) };
    const messages = [...chat().messages, answered, { role: "user", content: [result] }];
    const updated = await ask(token, chat({ contract: CONTRACT, messages, revision: old.last.revision }));
    assertEquals([updated.status, updated.last.code, updated.last.revision], [
      409,
      "revision_changed",
      REVISION,
    ]);
    // Wie die App: Denkblöcke weg, noch einmal mit der neuen Fassung.
    answered.content = answered.content.filter(({ type }: Json) => type !== "thinking");
    const again = await ask(token, chat({ contract: CONTRACT, messages, revision: REVISION }));
    assertEquals([again.last.type, again.last.revision], ["done", REVISION]);
    assert(names(1).includes("remember"));
  },
);

testAi("Merken, Vorschlagen und Ablehnen aus den Beispielen gehen bis zur KI durch", async (anthropic) => {
  const { token } = await newSession();
  const folder = new URL(`../../vertrag/${CONTRACT}/beispiele/`, import.meta.url);
  for (const name of ["gedaechtnis", "gemerkt", "vorgeschlagen", "nicht-gemerkt", "fremder-text"]) {
    const question = JSON.parse(await Deno.readTextFile(new URL(`anfrage-${name}.json`, folder)));
    const answer = await ask(token, { ...question, revision: REVISION });
    assertEquals(answer.last.type, "done", name);
    const sent = JSON.stringify(anthropic.calls.at(-1)!.body.messages);
    assertEquals(
      sent.replace(',"cache_control":{"type":"ephemeral"}', ""),
      JSON.stringify(question.messages),
      name,
    );
  }
});

testAi("Mahlzeit: Schema, kein Werkzeug, Antwort in einem Stück", async (anthropic) => {
  const { token } = await newSession();
  const estimate = await Deno.readTextFile(
    new URL(`../../vertrag/${CONTRACT}/beispiele/mahlzeit-antwort.json`, import.meta.url),
  );
  anthropic.replies = [{ content: [text(estimate)] }];
  const answer = await ask(token, meal([image(jpeg(1200, 900)), text("Schätze die Mahlzeit auf dem Foto.")]));
  const { body } = anthropic.calls[0]!;
  assertEquals([body.model, body.max_tokens, body.output_config.effort, body.tools], [
    "claude-sonnet-5-6",
    4000,
    "low",
    undefined,
  ]);
  const schema = JSON.parse(
    await Deno.readTextFile(new URL(`../../vertrag/${CONTRACT}/mahlzeit.json`, import.meta.url)),
  );
  assertEquals(body.output_config.format, { type: "json_schema", schema });
  assertEquals(assistantMessage(answer).content[0].text, estimate);
  assertEquals(answer.last.type, "done");
  await booked(["done", SONNET_COST]);
});

testAi("Mahlzeit passt nicht zum Schema: einmal still wiederholt, beide gebucht", async (anthropic) => {
  const bad: Reply = { content: [text("GEHEIM-verworfen")], stop: "schema_enforcement_failed" };
  const [once, twice, cut] = await Promise.all([newSession(), newSession(), newSession()]);
  anthropic.replies = [bad];
  const good = await ask(once.token, meal());
  assertEquals([good.last.type, assistantMessage(good).content[0].text], ["done", "Gut."]);
  assertFalse(good.text.includes("GEHEIM-verworfen"));
  assertEquals(good.events.filter(({ event }) => event === "message_start").length, 1);
  await booked(["done", 2 * SONNET_COST]);

  anthropic.replies = [bad, bad];
  const failed = await ask(twice.token, meal());
  assertEquals(failed.events.map(({ data }) => data), [{ type: "error", code: "unavailable" }]);
  assertEquals(anthropic.calls.length, 4);
  await booked(["done", 2 * SONNET_COST], ["done", 2 * SONNET_COST]);

  // Bricht der zweite ab, zählt der erste ganz und der zweite mit Höchstausgabe: 8 080 + 7 200 + 4 000 × 10.
  anthropic.replies = [bad, { content: [text("halb")], then: "end" }];
  assertEquals((await ask(cut.token, meal())).last, { type: "error", code: "unavailable" });
  await booked(["done", 2 * SONNET_COST], ["done", 2 * SONNET_COST], ["done", 55_280]);
});

testAi("Karten: Haiku mit Schema, ohne Werkzeuge, Antwort in einem Stück", async (anthropic) => {
  const { token } = await newSession();
  const folder = new URL(`../../vertrag/${CONTRACT}/`, import.meta.url);
  const set = await Deno.readTextFile(new URL("beispiele/karten-antwort.json", folder));
  anthropic.replies = [{ content: [{ type: "thinking", thinking: "" }, text(set)] }];
  const answer = await ask(token, cards());
  const { body } = anthropic.calls[0]!;
  assertEquals([body.model, body.max_tokens, body.output_config.effort, body.tools], [
    "claude-haiku-5-5",
    3000,
    "low",
    undefined,
  ]);
  const { answer: schema } = JSON.parse(await Deno.readTextFile(new URL("karten.json", folder)));
  assertEquals(body.output_config.format, { type: "json_schema", schema });
  assertEquals(body.messages, cards().messages);
  assertEquals(assistantMessage(answer).content[1].text, set);
  assertEquals(answer.last.type, "done");
  await booked(["done", HAIKU_COST]);

  const strange = JSON.parse(cards().messages[0].content[0].text);
  strange.areas.sleep.cycle_day = 3;
  const refused = await ask(token, cards([{ type: "text", text: JSON.stringify(strange) }]));
  assertEquals([refused.status, refused.last.code], [400, "invalid_request"]);
  assertEquals(anthropic.calls.length, 1);
});

testAi("Karten passen nicht zum Schema: einmal still wiederholt, beide gebucht", async (anthropic) => {
  const { token } = await newSession();
  anthropic.replies = [{ content: [text("GEHEIM-verworfen")], stop: "schema_enforcement_failed" }];
  const answer = await ask(token, cards());
  assertEquals([answer.last.type, assistantMessage(answer).content[0].text], ["done", "Gut."]);
  assertFalse(answer.text.includes("GEHEIM-verworfen"));
  await booked(["done", 2 * HAIKU_COST]);
});

testAi("Zwei Konten gleichzeitig, Platz für eine Reservierung: genau ein Aufruf", async (anthropic) => {
  const sessions = await Promise.all([newSession(), newSession()]);
  await setSwitch("daily_cap_microusd", String(RESERVED + 1));
  // Hängende Antworten: Die Reservierung des einen steht noch, wenn der andere fragt.
  anthropic.replies = [{ content: [text("a")], then: "hang" }, { content: [text("a")], then: "hang" }];
  const answers = await Promise.all(sessions.map(({ token }) => ask(token, chat())));
  assertEquals(answers.map(({ last }) => last.code).sort(), ["budget_used", "timeout"]);
  assertEquals(anthropic.calls.length, 1);
  await booked(["done", ABORT_COST]);
});

testAi("Kontingent, Schalter und Sperre lehnen vor dem Aufruf ab", async (anthropic) => {
  const { userId, token } = await newSession();
  await setSwitch("ai", "off");
  assertEquals((await ask(token, chat())).last, { type: "error", code: "ai_off" });
  await setSwitch("ai", "on");
  await sql`update public.accounts set blocked = true where user_id = ${userId}`;
  assertEquals((await ask(token, chat())).last, { type: "error", code: "blocked" });
  await sql`update public.accounts set blocked = false where user_id = ${userId}`;
  await sql`insert into public.requests (user_id, at, kind, model, state, day, cost_microusd)
    values (${userId}, now(), 'chat', 'claude-sonnet-5-6', 'done', intern.berlin_day(now()), 1500000)`;
  const { status, last } = await ask(token, chat());
  assertEquals([status, last.code, typeof last.resets_at], [429, "quota_used", "string"]);
  assertEquals(anthropic.received.length, 0);
});

testAi(
  "Recherche: Schalter aus ergibt 503 vor dem Strom, an kommt ein Ereignis, Suchen sind gebucht",
  async (anthropic) => {
    const { token } = await newSession();
    const off = await ask(token, research());
    assertEquals([off.status, off.last], [503, { type: "error", code: "research_off" }]);
    assertEquals([anthropic.received.length, await requests()], [0, []]);

    await setSwitch("research", "on");
    const url = "https://example.org/GEHEIM-seite";
    const found: Block[] = [
      { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "GEHEIM-suche" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srvtoolu_1",
        content: [{ type: "web_search_result", url, title: "GEHEIM-titel" }],
      },
    ] as Block[];
    const citations = [{
      type: "web_search_result_location",
      url,
      title: "GEHEIM-titel",
      cited_text: "GEHEIM",
    }];
    const cited = { type: "text", text: "GEHEIM-antwort.", citations } as Block;
    anthropic.replies = [
      { content: [...found, cited], usage: { web_search_requests: 2 } },
      { content: found, stop: "refusal", usage: { web_search_requests: 1 } },
      { content: [...found, cited], then: "break" },
    ];
    const { status, events, last } = await ask(token, research());
    assertEquals([status, events.length, Object.keys(last)], [200, 1, ["type", "answer", "quota"]]);
    assertEquals(last.answer, {
      paragraphs: ["GEHEIM-antwort."],
      sources: [{ title: "GEHEIM-titel", url }],
      is_cut: false,
    });
    const done: [string, number] = ["done", SONNET_COST + 2 * SEARCH_COST];
    await booked(done);
    assertEquals((await ask(token, research())).last, { type: "error", code: "refused" });
    assertEquals((await ask(token, research())).last, { type: "error", code: "unavailable" });
    await booked(done, ["done", SONNET_COST + SEARCH_COST], ["open", RESEARCH_RESERVED]);
    const rows = await sql`select searches from public.requests order by at`;
    assertEquals(rows.map(({ searches }) => searches), [2, 1, 0]);
  },
);

testAi("Konto während der Antwort gelöscht: Antwort und Buchung kommen zu Ende", async (anthropic) => {
  const { userId, token } = await newSession();
  anthropic.replies = [{ content: [text("a")], then: "hang" }];
  const asking = ask(token, chat());
  await until("Aufruf läuft", () => Promise.resolve(anthropic.calls.length === 1));
  await sql`delete from auth.users where id = ${userId}`;
  assertEquals((await asking).last, { type: "error", code: "timeout" });
  await booked(["done", ABORT_COST]);
});

testAi("Nur POST /ai mit Token der App", async (anthropic) => {
  const { token } = await newSession();
  for (
    const [response, status] of [
      [await send("abc", chat()), 401],
      [await send(token, chat(), { method: "PUT" }), 405],
      [await send(token, undefined, { body: "GEHEIM-kein-json" }), 400],
    ] as const
  ) {
    await response.body?.cancel();
    assertEquals(response.status, status);
  }
  assertEquals(anthropic.received.length, 0);
});
