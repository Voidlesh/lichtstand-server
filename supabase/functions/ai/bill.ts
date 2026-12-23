// Was eine Anfrage gekostet hat, auch wenn sie aus zwei Aufrufen besteht oder abbricht.
import type Anthropic from "@anthropic-ai/sdk";
import { type Usage, usageAfterAbort } from "../_shared/quota.ts";

const NOTHING: Usage = { input: 0, cache_write: 0, cache_read: 0, output: 0 };

/** Ein Aufruf bei Anthropic. Solange nichts gemeldet ist, sind seine Kosten unbekannt. */
export class Call {
  #input: Omit<Usage, "output"> | null = null;
  #output: number | null = null;
  #refused = false;

  constructor(readonly maxOutput: number) {}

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
    this.#output = usage.output_tokens;
  }

  /** Anthropic hat abgelehnt, ohne dass das Modell lief. */
  refused(): void {
    this.#refused = true;
  }

  usage(): Usage | null {
    if (this.#refused) return NOTHING;
    if (this.#input && this.#output !== null) return { ...this.#input, output: this.#output };
    return usageAfterAbort(this.#input, this.maxOutput);
  }
}

/** Summe aller Aufrufe. Ist einer unbekannt, `null`: Dann bleibt die Reservierung stehen. */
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
    };
  }
  return sum;
}
