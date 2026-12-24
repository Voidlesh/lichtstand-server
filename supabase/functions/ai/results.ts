// Lässt aus der App nur durch, was der Vertrag beschreibt. Zyklus, Laborwerte, Blutzucker und Blutdruck haben
// dort kein Feld. `illness` und `pain` sind nur für die eigene KI lesbar (`readable_by`).
// `contracts` sind alle gehaltenen Fassungen: Nach einem Update der App stehen im Verlauf noch Ergebnisse in alter Form.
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

/** Gesperrt ist, was irgendeine gehaltene Fassung sperrt. Sonst wirkte eine Sperre erst, wenn die letzte ältere geht. */
const hiddenIn = (contracts: Contract[]) =>
  new Set(contracts.flatMap((contract) => [...hiddenTags(contract, "assistant")]));

/** Ergebnis eines Werkzeugs: die Antwort genau dieser Aktion oder die Meldung, warum sie nicht ging. */
export function isAllowedResult(content: string, action: string, contracts: Contract[]): boolean {
  const value = parsed(content);
  const hidden = hiddenIn(contracts);
  return contracts.some((contract) =>
    [resultOf(action, contract), contract.aktionen.failure as unknown as Schema]
      .some((schema) => schema !== undefined && fits(value, schema, hidden))
  );
}

function isOverview(value: unknown, contract: Contract, hidden: Set<string>): boolean {
  const schema = resultOf("get_overview", contract);
  return schema !== undefined && fits(value, schema, hidden);
}

/** Das JSON in einem Ausschnitt. Mehrere Objekte mit Text dazwischen zählen einzeln, `{}` in einer Notiz zählt nicht. */
function jsonIn(part: string): unknown[] {
  const one = parsed(part);
  if (one !== undefined) return [one];
  const several = parsed(`[${part.replace(/\}[^{}"]*\{/g, "},{")}]`) as unknown[] | undefined;
  return several?.filter((value) => JSON.stringify(value) !== "{}") ?? [];
}

/**
 * Textblock der App vor der ersten Frage. JSON darin, als ganzer Block oder in einer Zeile, muss die Übersicht
 * sein. JSON ohne Feldnamen („[1]“ in einer Notiz) ist nur Text.
 */
export function isAllowedContext(text: string, contracts: Contract[]): boolean {
  const hidden = hiddenIn(contracts);
  const overview = (value: unknown) => contracts.some((contract) => isOverview(value, contract, hidden));
  // Zuerst als Ganzes: Eine einzelne Liste in der Übersicht sähe unten aus wie JSON für sich.
  if (overview(parsed(text))) return true;
  return [text, ...text.split("\n")].every((part) =>
    ["{}", "[]"].every(([open, close]) => {
      const json = part.slice(part.indexOf(open!), part.lastIndexOf(close!) + 1);
      return !/"\s*:/.test(json) || jsonIn(json).every(overview);
    })
  );
}
