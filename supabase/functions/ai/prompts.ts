// Was wir der KI sagen. Datum und Werte stehen nie hier, sondern im ersten Block der App.
import type Anthropic from "@anthropic-ai/sdk";
import { type Persona, PERSONAS } from "./prompts/personas.ts";

export type { Persona };

/**
 * Bei jeder Änderung an chat.md oder personas.ts um 1 erhöhen: Laufende Gespräche bekommen dann
 * `revision_changed`, statt an ungültigen Denkblöcken zu scheitern. ki_test.ts merkt es, wenn es fehlt.
 */
export const PROMPT_NUMBER = 6;

const read = (name: string) => Deno.readTextFileSync(new URL(`./prompts/${name}`, import.meta.url)).trim();
const CHAT = read("chat.md");
const PHOTO = read("photo.md");
const CARDS = read("cards.md");
const RESEARCH = read("research.md");

export function isPersona(value: unknown): value is Persona {
  return typeof value === "string" && Object.hasOwn(PERSONAS, value);
}

export function chatSystem(persona: Persona): Anthropic.TextBlockParam[] {
  return [
    { type: "text", text: CHAT },
    { type: "text", text: PERSONAS[persona], cache_control: { type: "ephemeral" } },
  ];
}

export function mealSystem(): Anthropic.TextBlockParam[] {
  return [{ type: "text", text: PHOTO }];
}

export function researchSystem(): Anthropic.TextBlockParam[] {
  return [{ type: "text", text: RESEARCH }];
}

export function cardsSystem(): Anthropic.TextBlockParam[] {
  return [{ type: "text", text: CARDS }];
}
