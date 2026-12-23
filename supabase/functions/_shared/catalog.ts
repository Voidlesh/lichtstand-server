// Was die App je Fassung des Vertrags kann: Werkzeuge und Schema der Mahlzeit.
import type Anthropic from "@anthropic-ai/sdk";
import { CONTRACTS } from "../../../vertrag/fassungen.ts";
import { ApiError } from "./http.ts";

export interface Contract {
  aktionen: {
    contract: number;
    actions: { id: string; summary: string; channels: string[]; schema: Record<string, unknown> }[];
  };
  mahlzeit: Record<string, unknown>;
  bereiche: { areas: Record<string, Record<string, unknown>> };
  uebungen: { id: string; equipment: string }[];
}

/** Kennt der Server nur neuere Fassungen, muss die App aktualisiert werden. */
export function contractOf(number: number, held: Record<number, Contract> = CONTRACTS): Contract {
  const contract = held[number];
  if (contract) return contract;
  const oldest = Math.min(...Object.keys(held).map(Number));
  throw new ApiError(number < oldest ? "app_outdated" : "invalid_request");
}

/** Reihenfolge wie im Vertrag: Jede Änderung daran macht Zwischenspeicher und Denkblöcke ungültig. */
export function assistantTools({ aktionen }: Contract): Anthropic.Tool[] {
  return aktionen.actions.filter((action) => action.channels.includes("assistant")).map((action) => ({
    name: action.id,
    description: action.summary,
    input_schema: action.schema as Anthropic.Tool.InputSchema,
    eager_input_streaming: true,
  }));
}
