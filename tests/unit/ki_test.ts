// Reine Logik der Function `ai`: Prompts, Fassungen, Prüfung der Anfrage, Kosten.
import { assert, assertEquals, assertFalse, assertThrows } from "@std/assert";
import { Call, total } from "../../supabase/functions/ai/bill.ts";
import { chatSystem, isPersona, mealSystem, PROMPT_NUMBER } from "../../supabase/functions/ai/prompts.ts";
import { checkQuestion } from "../../supabase/functions/ai/question.ts";
import { assistantTools, type Contract, contractOf } from "../../supabase/functions/_shared/catalog.ts";
import { ApiError } from "../../supabase/functions/_shared/http.ts";
import type Anthropic from "@anthropic-ai/sdk";

const PERSONAS = ["friendly", "direct", "calm", "analytic"] as const;
const rules = chatSystem("calm")[0]!.text;
const example = (name: string) =>
  JSON.parse(Deno.readTextFileSync(new URL(`../../vertrag/1/beispiele/${name}`, import.meta.url)));
const code = (fn: () => unknown) => assertThrows(fn, ApiError).code;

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
  assertEquals([PROMPT_NUMBER, hex.slice(0, 16)], [1, "fc0c2fe5ce56ca58"]);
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

Deno.test("Beispielanfragen und Beispielbereiche des Vertrags werden angenommen", () => {
  checkQuestion(example("anfrage-erste-frage.json"));
  const second = example("anfrage-nach-werkzeug.json");
  assertEquals(checkQuestion(second).messages, second.messages);
  for (const { name } of Deno.readDirSync(new URL("../../vertrag/1/beispiele/", import.meta.url))) {
    if (!name.startsWith("bereich-")) continue;
    second.messages[2].content[0].content = JSON.stringify(example(name));
    checkQuestion(second);
  }
});

Deno.test("Kein Ergebnis mit Zyklus, Labor, Blutzucker oder Blutdruck", () => {
  const check = (content: unknown) => {
    const question = example("anfrage-nach-werkzeug.json");
    question.messages[2].content[0].content = typeof content === "string" ? content : JSON.stringify(content);
    return checkQuestion(question);
  };
  for (
    const content of [
      { cycle: null },
      { days: [{ date: "2026-06-17", blood_pressure: "120/80" }] },
      { labResults: [] },
      { "blood-glucose": 1 },
      { not_shared: ["sleep", "cycle"] },
      { systolic: 120 },
      { overview: { menstrual_flow: 1 } },
    ]
  ) {
    assertEquals(code(() => check(content)), "invalid_request", JSON.stringify(content));
  }
  check({ name: "Bicycle Crunch", id: "bicycle-crunch", oxygen_pct: 97 });
  check("Zeitraum zu lang");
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
