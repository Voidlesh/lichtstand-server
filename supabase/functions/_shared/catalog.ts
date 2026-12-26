// Was die App je Fassung des Vertrags kann: Werkzeuge, Schema der Mahlzeit, Bereiche für den Abgleich.
import type Anthropic from "@anthropic-ai/sdk";
import { CONTRACTS } from "../../../vertrag/fassungen.ts";
import { ApiError } from "./http.ts";
import type { Schema } from "./schema.ts";

export interface ContractAction {
  id: string;
  kind: string;
  title: string;
  summary: string;
  /** Gilt nur für den Assistenten in der App. Eine verbundene KI bekommt andere Antworten. */
  assistant_note?: string;
  channels: string[];
  /** `area`: braucht den Bereich in `area`. `original_change`: den der ursprünglichen Änderung. */
  access: string;
  area?: string;
  /** Was die App gewöhnlich tut. Verlass ist darauf nicht: Sie kann auch bei `none` fragen und bei `always` nicht. */
  confirmation: string;
  schema: Record<string, unknown>;
  /** Ein Aufruf muss auch zu einer dieser Formen passen, wenn ein Feld die Grenzen eines anderen bestimmt. */
  variants?: Schema[];
  /** Fehlt nur bei Aktionen, die der Server selbst beantwortet. */
  result?: Record<string, unknown>;
}

export interface Contract {
  aktionen: {
    contract: number;
    actions: ContractAction[];
    failure: Record<string, unknown>;
    /** `value`: Form des Werts, `null` leert immer. */
    journal_tags: { id: string; readable_by: string[]; value: Schema }[];
    /** Hängt vom heutigen Tag oder vom ganzen Aufruf ab, deshalb nicht im Schema. */
    limits: {
      longest_period_days: number;
      oldest_days: number;
      plan_characters: number;
      plan_start_days_ahead: number;
      plan_units_per_call: number;
      undo_days: number;
    };
    /** Ab Vertrag 8: Anfrage der App und das Ergebnis darauf. */
    research?: { request: Schema; answer: Schema };
  };
  mahlzeit: Record<string, unknown>;
  /** Ab Vertrag 8. `limits` prüft die App, das Schema der KI kennt keine Längen. */
  karten?: { brief: Schema; answer: Record<string, unknown> };
}

/** Kennt der Server eine neuere Fassung, aber diese nicht, muss die App aktualisiert werden. */
export function contractOf(number: number, held: Record<number, Contract> = CONTRACTS): Contract {
  const contract = held[number];
  if (contract) return contract;
  const newest = Math.max(...Object.keys(held).map(Number));
  throw new ApiError(number < newest ? "app_outdated" : "invalid_request");
}

/** Für Kanäle ohne eigene Angabe der Fassung. */
export function newestContract(held: Record<number, Contract> = CONTRACTS): Contract {
  return held[Math.max(...Object.keys(held).map(Number))]!;
}

/** Eigene Einträge haben keine feste Kennung, über sie entscheidet die Freigabe in der App. */
export function hiddenTags({ aktionen }: Contract, channel: "assistant" | "mcp"): Set<string> {
  return new Set(
    aktionen.journal_tags.filter(({ readable_by }) => !readable_by.includes(channel)).map(({ id }) => id),
  );
}

/** Bereiche, in denen überhaupt etwas geändert werden kann. */
export function writableAreas({ aktionen }: Contract): Set<string> {
  return new Set(aktionen.actions.flatMap(({ kind, area }) => kind === "write" && area ? [area] : []));
}

/** Reihenfolge wie im Vertrag: Jede Änderung daran macht Zwischenspeicher und Denkblöcke ungültig. */
export function assistantTools({ aktionen }: Contract): Anthropic.Tool[] {
  return aktionen.actions.filter((action) => action.channels.includes("assistant")).map((action) => ({
    name: action.id,
    description: [action.summary, action.assistant_note].filter(Boolean).join(" "),
    input_schema: action.schema as Anthropic.Tool.InputSchema,
    eager_input_streaming: true,
  }));
}
