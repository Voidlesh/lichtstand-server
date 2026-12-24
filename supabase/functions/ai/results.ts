// Lässt aus der App nur durch, was der Vertrag beschreibt. Zyklus, Laborwerte, Blutzucker und Blutdruck haben
// dort kein Feld. `illness` und `pain` sind nur für die eigene KI lesbar (`readable_by`).
import { type Contract, hiddenTags } from "../_shared/catalog.ts";
import { fits, type Schema } from "../_shared/schema.ts";

function resultOf(action: string, { aktionen }: Contract): Schema | undefined {
  return aktionen.actions.find(({ id }) => id === action)?.result as Schema | undefined;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Ergebnis eines Werkzeugs: die Antwort genau dieser Aktion oder die Meldung, warum sie nicht ging. */
export function isAllowedResult(content: string, action: string, contract: Contract): boolean {
  const value = parsed(content);
  const hidden = hiddenTags(contract, "assistant");
  return [resultOf(action, contract), contract.aktionen.failure as unknown as Schema]
    .some((schema) => schema !== undefined && fits(value, schema, hidden));
}

/**
 * Textblock der App vor der ersten Frage. JSON darin, als ganzer Block oder in einer Zeile, muss die Übersicht
 * sein. JSON ohne Feldnamen („[1]“ in einer Notiz) ist nur Text.
 */
export function isAllowedContext(text: string, contract: Contract): boolean {
  const overview = resultOf("get_overview", contract);
  const hidden = hiddenTags(contract, "assistant");
  return [text, ...text.split("\n")].every((part) =>
    ["{}", "[]"].every(([open, close]) => {
      const json = part.slice(part.indexOf(open!), part.lastIndexOf(close!) + 1);
      if (!/"\s*:/.test(json)) return true;
      const value = parsed(json);
      return value === undefined || (overview !== undefined && fits(value, overview, hidden));
    })
  );
}
