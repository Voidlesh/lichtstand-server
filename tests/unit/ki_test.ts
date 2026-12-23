// Reine Logik der Function `ai`: Prompts, Fassungen, Prüfung der Anfrage, Kosten.
import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";
import { Call, total } from "../../supabase/functions/ai/bill.ts";
import { chatSystem, isPersona, mealSystem, PROMPT_NUMBER } from "../../supabase/functions/ai/prompts.ts";
import { checkQuestion } from "../../supabase/functions/ai/question.ts";
import { assistantTools, type Contract, contractOf } from "../../supabase/functions/_shared/catalog.ts";
import { ApiError } from "../../supabase/functions/_shared/http.ts";
import { isPhoto } from "../../supabase/functions/ai/photo.ts";
import { wasRefusedByApi } from "../../supabase/functions/_shared/anthropic.ts";
import { jpeg } from "../jpeg.ts";
import type Anthropic from "@anthropic-ai/sdk";
import { APIError } from "@anthropic-ai/sdk";

const PERSONAS = ["friendly", "direct", "calm", "analytic"] as const;
const rules = chatSystem("calm")[0]!.text;
const example = (name: string) =>
  JSON.parse(Deno.readTextFileSync(new URL(`../../vertrag/1/beispiele/${name}`, import.meta.url)));
const code = (fn: () => unknown) => assertThrows(fn, ApiError).code;
const accepted = (fn: () => unknown) => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};

Deno.test("Regeln nennen 112 und die TelefonSeelsorge", () => {
  assert(/Notruf 112/.test(rules));
  assert(/TelefonSeelsorge unter 0800 111 0 111/.test(rules));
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
  assertEquals([PROMPT_NUMBER, hex.slice(0, 16)], [1, "ba360dc61b29a665"]);
});

Deno.test("Jeder Ton ist bekannt, geerbte Namen nicht", () => {
  assert(PERSONAS.every(isPersona));
  assertFalse(isPersona("toString"));
});

Deno.test("Ältere Fassung bekommt ihre Werkzeuge, zu alte app_outdated", () => {
  const fake = (contract: number): Contract => ({
    aktionen: {
      contract,
      actions: [
        { id: `tool_${contract}`, summary: "", channels: ["mcp", "assistant"], schema: {} },
        { id: "only_mcp", summary: "", channels: ["mcp"], schema: {} },
      ],
    },
    mahlzeit: {},
    bereiche: { areas: {} },
    uebungen: [],
  });
  const held = { 2: fake(2), 3: fake(3), 4: fake(4) };
  assertEquals(assistantTools(contractOf(2, held)).map((tool) => tool.name), ["tool_2"]);
  assertEquals(code(() => contractOf(1, held)), "app_outdated");
  assertEquals(code(() => contractOf(5, held)), "invalid_request");

  const pick = (number: number) => contractOf(number, held);
  const question = { ...example("anfrage-erste-frage.json"), contract: 4 };
  assertEquals(checkQuestion(question, pick).revision, `4.${PROMPT_NUMBER}`);
  // Die App wurde mitten im Gespräch aktualisiert.
  const running = () => checkQuestion({ ...question, revision: `3.${PROMPT_NUMBER}` }, pick);
  assertEquals(code(running), "revision_changed");
  assertEquals(assertThrows(running, ApiError).details, { revision: `4.${PROMPT_NUMBER}` });
});

/** Zweite Anfrage des Vertrags mit diesem Ergebnis des Werkzeugs. */
function checkResult(content: unknown, is_error?: boolean) {
  const question = example("anfrage-nach-werkzeug.json");
  const result = question.messages[2].content[0];
  result.content = typeof content === "string" ? content : JSON.stringify(content);
  if (is_error !== undefined) result.is_error = is_error;
  return checkQuestion(question);
}

Deno.test("Beispielanfragen und Beispielbereiche des Vertrags werden angenommen", () => {
  checkQuestion(example("anfrage-erste-frage.json"));
  const second = example("anfrage-nach-werkzeug.json");
  assertEquals(checkQuestion(second).messages, second.messages);
  for (const { name } of Deno.readDirSync(new URL("../../vertrag/1/beispiele/", import.meta.url))) {
    if (!name.startsWith("bereich-")) continue;
    const area = example(name);
    // Das Beispiel gilt für die eigene KI. Der Assistent bekommt `illness` nicht.
    if (name === "bereich-journal.json") {
      assertEquals(code(() => checkResult(area)), "invalid_request");
      area.overview.entries = area.overview.entries.filter((entry: { tag_id: string }) =>
        entry.tag_id !== "illness"
      );
    }
    checkResult(area);
  }
});

Deno.test("Ergebnisse, die der Vertrag nicht beschreibt, werden abgelehnt", () => {
  for (
    const content of [
      { cycle: null },
      { cycle_day: 3 },
      { days: [{ date: "2026-06-17", period_start: true }] },
      { days: [{ date: "2026-06-17", blood_pressure: "120/80" }] },
      { overview: { hba1c: 5.4 } },
      { Zyklustag: 3 },
      { areas: { sleep: {}, labs: {} } },
      [{ ferritin: 80 }],
      { entries: [{ tag_id: "illness", value: 1 }] },
      { tags: [{ id: "pain", kind: "scale", name: "Schmerzen" }] },
      { insights: [{ tag_id: "period", outcome: "sleep" }] },
      { insights: [{ tag_id: "mood", outcome: "bloodGlucose" }] },
      { workouts: [{ kind: "ovulation" }] },
      { exercises: [{ id: "blood-pressure", equipment: "machine" }] },
      { exercises: [{ id: { cycle: 1 } }] },
      { constructor: 1 },
      "Blutdruck 120/80",
      '"Blutdruck 120/80"',
    ]
  ) {
    assertEquals(code(() => checkResult(content)), "invalid_request", JSON.stringify(content));
    // Als Fehler gemeldet, darf es höchstens Text sein.
    if (typeof content === "object") {
      assertEquals(code(() => checkResult(content, true)), "invalid_request", JSON.stringify(content));
    }
  }
  assertEquals(code(() => checkResult("x".repeat(501), true)), "invalid_request");
});

Deno.test("Eigene Namen und alle Antworten der Aktionen gehen durch", () => {
  const uuid = "6C1A0001-4C49-4348-5453-54414E440001";
  for (
    const content of [
      { days: [{ meals: [{ id: "0a1b2c3d", name: "Glucosesirup" }, { id: uuid, name: "Lab" }] }] },
      {
        routines: [{
          id: uuid.toLowerCase(),
          name: "Cycle",
          blocks: [{ exercise_id: "plank", name: "Labs" }],
        }],
      },
      { tags: [{ id: `custom-${uuid}`, kind: "yes_no", name: "Blutzucker gemessen" }], not_shared: 1 },
      { weeks: [{ from: "2026-06-15", to: "2026-06-17", tags: [{ tag_id: "mood", days: 3, mean: 3.67 }] }] },
      { weeks: [{ workouts: 2, minutes: 80, kinds: { running: 1, strength: 1 } }] },
      {
        exercises: [{
          id: "plank",
          name: "Planke",
          muscles: ["Bauch"],
          equipment: "bodyweight",
          is_timed: true,
        }],
        total: 1,
      },
      { as_of: "x", today: "2026-06-17", is_demo: false, areas: { sleep: { score: 81 }, body: {} } },
      { state: "shown_to_user" },
      { summary: "Plan „Zyklus Kraft“ angelegt", plan_id: "9f8e7d6c", note: "Cycle" },
      { summary: "Verschoben", changes: ["Laborlauf auf Mittwoch"] },
      { units: [{ id: "519c7d89", revision: "85dad2eb", kind: "football" }] },
      {},
    ]
  ) assert(accepted(() => checkResult(content)), JSON.stringify(content));
  assert(accepted(() => checkResult("Höchstens 92 Tage auf einmal, das sind 120.", true)));
});

Deno.test("Übersicht vor der ersten Frage wird geprüft, die Frage selbst ist frei", () => {
  const check = (...texts: string[]) => {
    const question = example("anfrage-erste-frage.json");
    question.messages[0].content = texts.map((text) => ({ type: "text", text }));
    return checkQuestion(question);
  };
  const good = '{"areas":{"nutrition":{"kcal":1900}}}';
  const bad = '{"areas":{"sleep":{"score":81}},"cycle_day":3}';
  const pretty = JSON.stringify(JSON.parse(bad), null, 2);
  for (
    const texts of [
      ["[Stand: Mittwoch, 17.06.2026, 14:38 Uhr]", good, "Wie geht es mir?"],
      [`[Stand: heute]\nÜbersicht: ${good}\nGemerkt: mag {Klammern}`, "Wie geht es mir?"],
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

Deno.test("Kosten 0 nur, wenn das Modell sicher nicht lief", () => {
  const refused = (status: number | undefined) =>
    wasRefusedByApi(new APIError(status, undefined, undefined, new Headers()));
  assertEquals([400, 402, 429, 499, 529].map(refused), Array(5).fill(true));
  assertEquals([undefined, 500, 502, 503, 504].map(refused), Array(5).fill(false));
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
