// Baut den Aufruf bei Anthropic. Kein `thinking`, keine Sampling-Werte, kein erzwungenes Werkzeug: alles davon ergibt 400.
import type Anthropic from "@anthropic-ai/sdk";
import { assistantTools } from "../_shared/catalog.ts";
import type { Attribution } from "../_shared/profile.ts";
import { cardsSystem, chatSystem, mealSystem, researchSystem } from "./prompts.ts";
import type { Question } from "./question.ts";

export type CallParams = Omit<Anthropic.MessageCreateParamsNonStreaming, "stream">;

/** Je Recherche, auch über eine Pause hinweg: So zählt Anthropic `max_uses`. */
export const MAX_SEARCHES = 3;

/**
 * `maxInput` in Token. Unterhalb von `countFromBytes` ist die Grenze sicher eingehalten: Kein Token ist kürzer
 * als ein Byte, dazu kommen höchstens rund 18 000 Token für Regeln, Werkzeuge und Fotos (sonst 4 000).
 */
export const LIMITS = {
  chat: { countFromBytes: 60_000, maxInput: 80_000 },
  meal: { countFromBytes: 4_000, maxInput: 8_000 },
  cards: { countFromBytes: 16_000, maxInput: 20_000 },
  research: { countFromBytes: 4_000, maxInput: 8_000 },
} as const;

export function callParams(question: Question, { profile, pseudonym }: Attribution): CallParams {
  const { model, contract } = question;
  const attribution = {
    metadata: { user_id: pseudonym },
    ...(profile ? { user_profile_id: profile } : {}),
  };
  if (question.kind === "meal") {
    return {
      model,
      max_tokens: 4_000,
      system: mealSystem(),
      messages: question.messages,
      output_config: { effort: "low", format: { type: "json_schema", schema: contract.mahlzeit } },
      ...attribution,
    };
  }
  if (question.kind === "cards") {
    return {
      model,
      max_tokens: 3_000,
      system: cardsSystem(),
      messages: question.messages,
      output_config: { effort: "low", format: { type: "json_schema", schema: contract.karten!.answer } },
      ...attribution,
    };
  }
  if (question.kind === "research") {
    return {
      model,
      max_tokens: 3_000,
      system: researchSystem(),
      messages: question.messages,
      // Die Grundfassung: Neuere filtern mit eigenem Code, den es für eine kurze Frage nicht braucht.
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: MAX_SEARCHES }],
      output_config: { effort: "low" },
      ...attribution,
    };
  }
  return {
    model,
    max_tokens: 6_000,
    tools: assistantTools(contract),
    system: chatSystem(question.persona),
    messages: cachedToTheEnd(question.messages),
    output_config: { effort: "medium" },
    ...attribution,
  };
}

/** Marke am letzten Block, damit die nächste Runde das Gespräch bis hier aus dem Zwischenspeicher liest. */
function cachedToTheEnd(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = messages.at(-1)!;
  const blocks = last.content as Anthropic.TextBlockParam[];
  const marked = { ...blocks.at(-1)!, cache_control: { type: "ephemeral" as const } };
  return [...messages.slice(0, -1), { ...last, content: [...blocks.slice(0, -1), marked] }];
}
