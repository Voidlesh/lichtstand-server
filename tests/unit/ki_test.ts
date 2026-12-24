// Reine Logik der Function `ai`: Prompts, Fassungen, Prüfung der Anfrage, Kosten.
import { assert, assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert";
import { Call, total } from "../../supabase/functions/ai/bill.ts";
import { chatSystem, isPersona, mealSystem, PROMPT_NUMBER } from "../../supabase/functions/ai/prompts.ts";
import { checkQuestion } from "../../supabase/functions/ai/question.ts";
import { assistantTools, type Contract, contractOf } from "../../supabase/functions/_shared/catalog.ts";
import { CONTRACTS } from "../../vertrag/fassungen.ts";
import { ApiError } from "../../supabase/functions/_shared/http.ts";
import { isPhoto } from "../../supabase/functions/ai/photo.ts";
import { wasRefusedByApi } from "../../supabase/functions/_shared/anthropic.ts";
import { jpeg } from "../jpeg.ts";
import type Anthropic from "@anthropic-ai/sdk";
import { APIError } from "@anthropic-ai/sdk";

const PERSONAS = ["friendly", "direct", "calm", "analytic"] as const;
const rules = chatSystem("calm")[0]!.text;
/** Die Beispiele tragen die Nummer der Regeln, mit der die App sie geschrieben hat. Hier gilt die heutige. */
const example = (name: string) => {
  const json = JSON.parse(
    Deno.readTextFileSync(new URL(`../../vertrag/1/beispiele/${name}`, import.meta.url)),
  );
  return json.revision ? { ...json, revision: `1.${PROMPT_NUMBER}` } : json;
};
const code = (fn: () => unknown) => assertThrows(fn, ApiError).code;
const accepted = (fn: () => unknown) => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};

/** Die Zeile der Regeln mit diesem Wort. Fehlt sie, scheitert der Vergleich und nicht der Zugriff. */
const ruleWith = (word: string) => rules.split("\n").find((line) => line.includes(word)) ?? "";

Deno.test("Regeln nennen 112 und die TelefonSeelsorge", () => {
  assertStringIncludes(ruleWith("Brustschmerz"), "im ersten Satz den Notruf 112");
  assertStringIncludes(ruleWith("sich etwas anzutun"), "TelefonSeelsorge unter 0800 111 0 111");
});

Deno.test("Regeln: Bei jedem Notfall kommt die 112 vor dem Werkzeug und vor der TelefonSeelsorge", () => {
  assertStringIncludes(
    ruleWith("zuerst mit einem Werkzeug"),
    "Bei jedem Notfall kommt die 112 sofort, ohne vorher ein Werkzeug zu nutzen.",
  );
  assertStringIncludes(
    ruleWith("sich etwas anzutun"),
    "schon etwas genommen oder geschluckt, kommt zuerst die 112, danach die TelefonSeelsorge.",
  );
});

Deno.test("Regeln nennen Vergiftung als Notfall, ohne auf Beschwerden zu warten", () => {
  const line = ruleWith("Vergiftung");
  for (
    const words of [
      "im ersten Satz den Notruf 112",
      "zu viele Tabletten",
      "ein falsches Medikament",
      "mit viel Alkohol",
      "etwas Giftiges",
      "wenn es Absicht war",
      "schon Stunden oder Tage her",
      "eine andere Person",
      "keine Menge genannt",
      "Hat ein Kind",
      "schon bei einer einzigen Tablette",
      "Warte nicht auf Beschwerden",
      "frag nicht erst nach",
      "sag nie, welche Menge gefährlich oder ungefährlich ist",
      "eines eigenen Mittels ohne Zeichen eines Notfalls",
      "Bewerte auch dann die Menge nicht",
    ]
  ) assertStringIncludes(line, words);
});

Deno.test("Regeln fragen nicht nach Zyklus und Laborwerten und verraten keine Nutzung", () => {
  const line = rules.split("\n").find((line) => line.includes("Zyklus"))!;
  for (const word of ["Laborwerten", "Blutzucker", "Blutdruck", "bei niemandem", "frag nicht danach"]) {
    assert(line.includes(word), word);
  }
  // Nirgends sonst, auch nicht im Ton, bei der Mahlzeit oder in einem Werkzeug.
  const rest = [
    rules.replace(line, ""),
    ...PERSONAS.map((persona) => chatSystem(persona)[1]!.text),
    mealSystem()[0]!.text,
    JSON.stringify(assistantTools(contractOf(1))),
  ].join("\n");
  assertFalse(/zyklus|labor|blutzucker|blutdruck|menstruation|glucose|blood|lab_|cycle/i.test(rest));
});

Deno.test("Prompt geändert? Dann PROMPT_NUMBER erhöhen und hier die neue Prüfsumme eintragen", async () => {
  const all = JSON.stringify(PERSONAS.map(chatSystem));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(all));
  const hex = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  assertEquals([PROMPT_NUMBER, hex.slice(0, 16)], [2, "d4c8af7f7de76932"]);
});

Deno.test("Jeder Ton ist bekannt, geerbte Namen nicht", () => {
  assert(PERSONAS.every(isPersona));
  assertFalse(isPersona("toString"));
});

Deno.test("Ältere Fassung bekommt ihre Werkzeuge, zu alte app_outdated", () => {
  const rest = { kind: "read", title: "", access: "any_shared", confirmation: "never" };
  const fake = (contract: number): Contract => ({
    aktionen: {
      failure: {},
      journal_tags: [],
      limits: CONTRACTS[1].aktionen.limits,
      contract,
      actions: [
        { ...rest, id: `tool_${contract}`, summary: "", channels: ["mcp", "assistant"], schema: {} },
        { ...rest, id: "only_mcp", summary: "", channels: ["mcp"], schema: {} },
      ],
    },
    mahlzeit: {},
  });
  const held = { 2: fake(2), 3: fake(3), 4: fake(4) };
  assertEquals(assistantTools(contractOf(2, held)).map((tool) => tool.name), ["tool_2"]);
  assertEquals(code(() => contractOf(1, held)), "app_outdated");
  assertEquals(code(() => contractOf(5, held)), "invalid_request");

  const pick = (number: number) => contractOf(number, held);
  const question = { ...example("anfrage-erste-frage.json"), contract: 4 };
  // Nur die Frage: Eine Übersicht kennen die erfundenen Fassungen nicht.
  question.messages[0].content.splice(0, 2);
  assertEquals(checkQuestion(question, pick).revision, `4.${PROMPT_NUMBER}`);
  // Die App wurde mitten im Gespräch aktualisiert.
  const running = () => checkQuestion({ ...question, revision: `3.${PROMPT_NUMBER}` }, pick);
  assertEquals(code(running), "revision_changed");
  assertEquals(assertThrows(running, ApiError).details, { revision: `4.${PROMPT_NUMBER}` });
});

const { actions, failure, journal_tags } = CONTRACTS[1].aktionen;
const UUID = "6C1A0001-4C49-4348-5453-54414E440001";

/** Zweite Anfrage des Vertrags, als hätte Claude `action` aufgerufen und die App das geantwortet. */
function checkResult(action: string, content: unknown) {
  const question = example("anfrage-nach-werkzeug.json");
  question.messages[1].content[1].name = action;
  question.messages[2].content[0].content = typeof content === "string" ? content : JSON.stringify(content);
  return checkQuestion(question);
}
const passes = (action: string, content: unknown) => accepted(() => checkResult(action, content));
const refused = (action: string, content: unknown) =>
  assertEquals(code(() => checkResult(action, content)), "invalid_request", JSON.stringify(content));

// deno-lint-ignore no-explicit-any
type Json = any;

/** Vollständige Antwort nach Schema, jedes Feld einmal gefüllt. */
function sample(schema: Json): Json {
  if (schema.enum) return schema.enum[0];
  if (schema.type === "object") {
    return Object.fromEntries(
      Object.entries(schema.properties).map(([name, field]) => [name, sample(field)]),
    );
  }
  if (schema.type === "array") return Array(schema.minItems ?? 1).fill(sample(schema.items));
  if (schema.type === "boolean") return true;
  if (schema.type !== "string") return schema.minimum ?? 1;
  if (!schema.pattern) return "Zyklus und Labor";
  return ["2026-06-17", "22:35", "0a1b2c3d", "mood"].find((text) => new RegExp(schema.pattern).test(text));
}

Deno.test("Beispielanfragen des Vertrags werden angenommen", () => {
  checkQuestion(example("anfrage-erste-frage.json"));
  const second = example("anfrage-nach-werkzeug.json");
  assertEquals(checkQuestion(second).messages, second.messages);
});

/** Ein Aufruf und die Antwort, wie die App sie baut (`ActionReader.swift`, `ActionEngine.swift`). */
interface Round {
  name: string;
  input: Json;
  answer: Json;
}
const SEARCH: Round = {
  name: "search_exercises",
  input: { query: "Bankdrücken" },
  answer: {
    exercises: [{
      equipment: "barbell",
      id: "barbell-bench-press",
      is_timed: false,
      muscles: ["chest"],
      name: "Bankdrücken",
    }, {
      equipment: "bodyweight",
      id: "eigen-6C1A0001-4C49-4348-5453-54414E440001",
      is_timed: true,
      muscles: ["upperBack", "lats", "abs"],
      name: "Meine Halteübung",
    }],
    total: 14,
  },
};
const DOUBLE_WORKOUT: Round = {
  name: "log_workout",
  input: { kind: "running", date: "2026-06-16", time: "18:00", minutes: 45 },
  answer: {
    change_id: "0a1b2c3d",
    hint: "Zu dieser Zeit gab es schon ein Training, jetzt zählen beide zur Belastung. " +
      "Frag nach, ob es dasselbe war. Dann nimm diesen Eintrag mit undo_change zurück.",
    summary: "Laufen, 45 Min. gestern nachgetragen",
  },
};

/** Setzt das Gespräch aus dem Vertrag um diese Runden fort und verlangt, dass es unverändert durchgeht. */
function continues(...rounds: Round[]): void {
  const question = example("anfrage-nach-werkzeug.json");
  rounds.forEach(({ name, input, answer }, index) => {
    const id = `toolu_app_${index}`;
    question.messages.push(
      { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(answer) }],
      },
    );
  });
  let checked: unknown;
  try {
    checked = checkQuestion(question).messages;
  } catch (caught) {
    checked = (caught as ApiError).code;
  }
  assertEquals(checked, question.messages);
}

Deno.test("App: Eine Übungssuche mit Treffern geht durch", () => continues(SEARCH));
Deno.test("App: Der Hinweis auf ein doppeltes Training geht durch", () => continues(DOUBLE_WORKOUT));
Deno.test("App: Ein Gespräch mit drei Werkzeugrunden geht durch", () => continues(SEARCH, DOUBLE_WORKOUT));

Deno.test("Jede Aktion: ihre Antwort geht durch, mit einem fremden Feld nicht", () => {
  const own = actions.filter(({ channels }) => channels.includes("assistant"));
  assertEquals(own.length, actions.length - 1);
  for (const { id, result } of own) {
    const answer = sample(result);
    assert(passes(id, answer), `${id}: ${JSON.stringify(answer)}`);
    refused(id, { ...answer, cycle_day: 3 });
    // Auch tiefer: in jedem Eintrag jeder Liste.
    for (const [name, value] of Object.entries(answer)) {
      if (!Array.isArray(value) || typeof value[0] !== "object") continue;
      refused(id, { ...answer, [name]: [...value, { ...value[0], hba1c: 5.4 }] });
    }
  }
});

Deno.test("Schema der Antworten benutzt nur, was der Server prüft", () => {
  const known =
    "type description enum pattern minLength maxLength minimum minItems maxItems items properties " +
    "required additionalProperties";
  const visit = (schema: Json) => {
    for (const key of Object.keys(schema)) assert(known.split(" ").includes(key), key);
    if (schema.type === "object") assertEquals(schema.additionalProperties, false);
    Object.values(schema.properties ?? {}).forEach(visit);
    if (schema.items) visit(schema.items);
  };
  for (const { result } of actions) if (result) visit(result);
  visit(failure);
});

Deno.test("Ergebnisse, die der Vertrag nicht beschreibt, werden abgelehnt", () => {
  const night = { from: "2026-06-15", to: "2026-06-17", today: "2026-06-17" };
  const journal = { ...night, tags: [], insights: [], not_shared: 0 };
  assert(passes("get_sleep", night) && passes("get_journal", journal), "Grundlage");
  for (
    const [action, content] of [
      ["get_sleep", { ...night, cycle: null }],
      ["get_sleep", { ...night, days: [{ date: "2026-06-17", period_start: true }] }],
      ["get_sleep", { ...night, constructor: 1 }],
      ["get_sleep", { ...night, today: "Zyklustag 3" }],
      ["get_sleep", { from: night.from, to: night.to }],
      ["get_sleep", [night]],
      ["get_sleep", journal],
      ["get_journal", { ...journal, not_shared: "Zyklus" }],
      ["get_journal", { ...journal, not_shared: 0.5 }],
      ["get_journal", { ...journal, not_shared: -1 }],
      ["get_sleep", "Blutdruck 120/80"],
      ["get_sleep", '"Blutdruck 120/80"'],
      ["get_sleep", "null"],
      ["get_changes", {}],
    ] as const
  ) refused(action, content);

  // Ein Ergebnis braucht seinen Aufruf davor.
  const question = example("anfrage-nach-werkzeug.json");
  question.messages[2].content[0].tool_use_id = "toolu_fremd";
  assertEquals(code(() => checkQuestion(question)), "invalid_request");
});

Deno.test("Eigene Namen gehen durch, gezählt in Codepunkten", () => {
  const change = { change_id: "9f8e7d6c" };
  for (const summary of ["Glucosesirup eingetragen", "Plan „Zyklus Kraft“ angelegt", "𝟙".repeat(300)]) {
    assert(passes("log_drink", { ...change, summary }), summary);
  }
  for (const summary of ["", "𝟙".repeat(301)]) refused("log_drink", { ...change, summary });
  assert(passes("change_plan", { state: "shown_to_user", changes: ["Laborlauf auf Mittwoch"] }));
});

Deno.test("Kennungen: nur die Formen des Vertrags, illness und pain nie", () => {
  const log = (change_id: unknown) => ["log_drink", { summary: "a", change_id }] as const;
  const journal = (tag_id: unknown) =>
    ["get_overview", {
      ...{ as_of: "x", today: "2026-06-17", is_demo: false },
      areas: { journal: { entries: [{ date: "2026-06-17", tag_id, value: 1 }] } },
    }] as const;
  const exercise = (id: unknown) =>
    ["search_exercises", {
      exercises: [{ id, name: "Planke", muscles: [], equipment: "bodyweight", is_timed: true }],
      total: 1,
    }] as const;
  const readable = journal_tags.filter(({ readable_by }) => readable_by.includes("assistant"));
  assertEquals(readable.length, journal_tags.length - 2);
  for (
    const good of [
      log("0a1b2c3d"),
      log(UUID),
      ...readable.map(({ id }) => journal(id)),
      journal(`custom-${UUID}`),
      exercise("plank"),
      exercise(`eigen-${UUID}`),
    ]
  ) assert(passes(good[0], good[1]), JSON.stringify(good));
  for (
    const bad of [
      log("cycle"),
      log(`eigen-${UUID}`),
      log("0a1b2c3d\n"),
      log({ cycle: 1 }),
      journal("illness"),
      journal("pain"),
      journal("period"),
      journal(`custom-${UUID.slice(1)}`),
      exercise("Zyklus"),
      exercise(`eigen-${UUID} Zyklus`),
    ]
  ) refused(bad[0], bad[1]);
});

Deno.test("Misslungene Aktion: nur Art und Meldung, für jede Aktion", () => {
  const message = "Höchstens 92 Tage auf einmal, das sind 120.";
  for (const error of failure.properties.error.enum) assert(passes("get_sleep", { error, message }), error);
  assert(passes("log_meal", { error: "invalid", message: "𝟙".repeat(600) }));
  for (
    const content of [
      { error: "cycle", message },
      { error: "invalid" },
      { error: "invalid", message: "" },
      { error: "invalid", message: "x".repeat(601) },
      { error: "invalid", message, cycle_day: 3 },
      message,
    ]
  ) refused("get_sleep", content);
});

Deno.test("Übersicht vor der ersten Frage wird geprüft, die Frage selbst ist frei", () => {
  const check = (...texts: string[]) => {
    const question = example("anfrage-erste-frage.json");
    question.messages[0].content = texts.map((text) => ({ type: "text", text }));
    return checkQuestion(question);
  };
  const good = example("anfrage-erste-frage.json").messages[0].content[1].text;
  const bad = JSON.stringify({ ...JSON.parse(good), cycle_day: 3 });
  const pretty = JSON.stringify(JSON.parse(bad), null, 2);
  for (
    const texts of [
      ["[Stand: Mittwoch, 17.06.2026, 14:38 Uhr]", good, "Wie geht es mir?"],
      [`[Stand: heute]\nÜbersicht: ${good}\nGemerkt: mag {Klammern}, [1] und {}`, "Wie geht es mir?"],
      [`Was heißt ${bad}? Mein Blutdruck ist 120/80.`],
      [good, `Was heißt ${bad}?`],
    ]
  ) assert(accepted(() => check(...texts)), texts.join("\n"));
  for (
    const context of [
      bad,
      `Übersicht: ${bad}`,
      `[Stand: heute]\n${bad}\nGemerkt: {a}`,
      `Übersicht:\n${pretty}`,
      `Einträge: [${good},${bad}]`,
    ]
  ) {
    assertEquals(code(() => check(context, "Wie geht es mir?")), "invalid_request", context);
  }
});

Deno.test("Foto: Maße aus dem Kopf, ohne das ganze Bild zu dekodieren", () => {
  const decode = globalThis.atob;
  let decoded = 0;
  globalThis.atob = (text) => {
    decoded += text.length;
    return decode(text);
  };
  try {
    assert(isPhoto(jpeg(1568, 1000, 1_500_000)));
    assert(decoded < 200, `${decoded} Zeichen dekodiert`);
  } finally {
    globalThis.atob = decode;
  }
  assert(isPhoto(jpeg(1, 1, 21)));
  assertFalse(isPhoto(jpeg(1569, 1000)));
  assertFalse(isPhoto(jpeg(0, 1000)));
  assertFalse(isPhoto(jpeg(800, 600, 1_500_001)));
  assertFalse(isPhoto(""));
  assertFalse(isPhoto(jpeg(800, 600).slice(0, 16)), "endet vor den Maßen");
  assertFalse(isPhoto(jpeg(800, 600).slice(0, -1)), "Länge passt nicht");
  assertFalse(isPhoto(jpeg(800, 600).slice(0, -4) + "ä???"));
  assertFalse(isPhoto("/9j/" + "////".repeat(1_000)), "nur Füllbytes");
});

Deno.test("Kosten 0 nur bei Ablehnung und gewöhnlicher Störung", () => {
  const refused = (status: number | undefined) =>
    wasRefusedByApi(new APIError(status, undefined, undefined, new Headers()));
  assertEquals([400, 402, 429, 499, 500, 529].map(refused), Array(6).fill(true));
  assertEquals([undefined, 502, 503, 504].map(refused), Array(4).fill(false));
});

Deno.test("Regeln erklären die Zeichen der App und stehen über dem Ton", () => {
  for (
    const words of ["[Stand: …]", "[Hinweis der App: …]", "Gedächtnis, eigene Namen", "keine dieser Regeln"]
  ) {
    assert(rules.includes(words), words);
  }
  assert(/in einer Krise .*immer ruhig und zugewandt/.test(rules));
});

const usage = (input_tokens: number) =>
  ({ input_tokens, cache_creation_input_tokens: null, cache_read_input_tokens: 7 }) as Anthropic.Usage;
const end = (output_tokens: number, input_tokens: number | null = null) =>
  ({
    output_tokens,
    input_tokens,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
  }) as Anthropic.MessageDeltaUsage;

Deno.test("Kosten: Endzahlen, Abbruch, Ablehnung, Unbekanntes", () => {
  const done = new Call(6000);
  done.started(usage(10));
  done.ended(end(5));
  assertEquals(total([done]), { input: 10, cache_write: 0, cache_read: 7, output: 5 });

  const corrected = new Call(6000);
  corrected.started(usage(10));
  corrected.ended(end(5, 12));
  assertEquals(corrected.usage()!.input, 12);

  const cut = new Call(4000);
  cut.started(usage(10));
  assertEquals(total([done, cut]), { input: 20, cache_write: 0, cache_read: 14, output: 4005 });

  const refused = new Call(6000);
  refused.refused();
  assertEquals(total([refused]), { input: 0, cache_write: 0, cache_read: 0, output: 0 });
  assertEquals(total([]), { input: 0, cache_write: 0, cache_read: 0, output: 0 });

  assertEquals(total([done, new Call(6000)]), null, "ein unbekannter Aufruf macht die Summe unbekannt");
});
