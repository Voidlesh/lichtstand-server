// Was eine Anfrage gekostet hat, auch wenn sie aus zwei Aufrufen besteht oder abbricht.
import type Anthropic from "@anthropic-ai/sdk";
import { type Usage, usageAfterAbort } from "../_shared/quota.ts";

const NOTHING: Usage = { input: 0, cache_write: 0, cache_read: 0, output: 0, searches: 0 };

/** Ein Aufruf bei Anthropic. Solange nichts gemeldet ist, sind seine Kosten unbekannt. */
export class Call {
  #input: Omit<Usage, "output" | "searches"> | null = null;
  #output: number | null = null;
  #refused = false;
  #searches: number | null = null;
  #hasResults = false;
  #hasFinalInput = false;

  /** `maxSearches`: so oft darf der Aufruf im Netz suchen. */
  constructor(readonly maxOutput: number, readonly maxSearches = 0) {}

  /** Es gab Treffer oder Fehler der Suche, aber keine Zahl dazu. */
  get isMissingSearches(): boolean {
    return this.#hasResults && this.#searches === null;
  }

  get hasInput(): boolean {
    return this.#input !== null;
  }

  /** `message_start`: Die Eingabe steht fest, die Ausgabe noch nicht. */
  started(usage: Anthropic.Usage): void {
    this.#input = {
      input: usage.input_tokens,
      cache_write: usage.cache_creation_input_tokens ?? 0,
      cache_read: usage.cache_read_input_tokens ?? 0,
    };
  }

  /** `message_delta`: Endzahlen. Die Eingabe steht dort nicht immer dabei. */
  ended(usage: Anthropic.MessageDeltaUsage): void {
    if (this.#input) {
      this.#input = {
        input: usage.input_tokens ?? this.#input.input,
        cache_write: usage.cache_creation_input_tokens ?? this.#input.cache_write,
        cache_read: usage.cache_read_input_tokens ?? this.#input.cache_read,
      };
    }
    this.#hasFinalInput = typeof usage.input_tokens === "number";
    this.#output = usage.output_tokens;
    this.#searches = usage.server_tool_use?.web_search_requests ?? null;
  }

  /** Im Strom kam das Ergebnis einer Suche. */
  searched(): void {
    this.#hasResults = true;
  }

  /** Anthropic hat abgelehnt, ohne dass das Modell lief. */
  refused(): void {
    this.#refused = true;
  }

  usage(): Usage | null {
    if (this.#refused) return NOTHING;
    // Die Eingabe vom Anfang enthält die Treffer nicht.
    if (this.#hasResults && !this.#hasFinalInput) return null;
    if (this.#input && this.#output !== null) {
      return { ...this.#input, output: this.#output, searches: this.#searches ?? 0 };
    }
    // Wie viele Treffer das Modell bis zum Abbruch gelesen hat, meldet niemand: Die Reservierung bleibt stehen.
    if (this.maxSearches > 0) return null;
    return usageAfterAbort(this.#input, this.maxOutput);
  }
}

/**
 * Summe aller Aufrufe. Ist einer unbekannt, `null`: Dann bleibt die Reservierung stehen. Fehlt nur die Zahl der
 * Suchen, gilt die höchste erlaubte. Sie zählt für alle Aufrufe zusammen.
 */
export function total(calls: Call[]): Usage | null {
  let sum = NOTHING;
  for (const call of calls) {
    const usage = call.usage();
    if (!usage) return null;
    sum = {
      input: sum.input + usage.input,
      cache_write: sum.cache_write + usage.cache_write,
      cache_read: sum.cache_read + usage.cache_read,
      output: sum.output + usage.output,
      searches: sum.searches + usage.searches,
    };
  }
  const assumed = Math.max(
    0,
    ...calls.filter((call) => call.isMissingSearches).map((call) => call.maxSearches),
  );
  return { ...sum, searches: Math.max(sum.searches, assumed) };
}
