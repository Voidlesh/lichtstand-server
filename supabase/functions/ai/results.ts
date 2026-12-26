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

/** So beginnt ein JSON-Objekt mit mindestens einem Feld. `{Klammern}`, `{}` und `[1]` in einer Notiz sind nur Text. */
const OBJECT = /\{\s*"(?:[^"\\]|\\.)*"\s*:/s;

/** Das Objekt am Anfang, bis zu seiner schließenden Klammer. Klammern in Texten zählen nicht mit. */
function firstObject(text: string): string {
  let depth = 0;
  for (const { 0: token, index } of text.matchAll(/"(?:[^"\\]|\\.?)*(?:"|$)|[{}]/gs)) {
    if (token === "{") depth++;
    if (token === "}" && --depth === 0) return text.slice(0, index + 1);
  }
  return text;
}

/**
 * Textblock der App vor der ersten Frage. Jedes JSON-Objekt darin muss die Übersicht sein, egal was daneben steht.
 * Was nur so beginnt und kein gültiges JSON ist, wird auch abgelehnt.
 */
export function isAllowedContext(text: string, contracts: Contract[]): boolean {
  const hidden = hiddenIn(contracts);
  const overview = (value: unknown) => contracts.some((contract) => isOverview(value, contract, hidden));
  let rest = text;
  for (let start = rest.search(OBJECT); start >= 0; start = rest.search(OBJECT)) {
    const object = firstObject(rest.slice(start));
    if (!overview(parsed(object))) return false;
    rest = rest.slice(start + object.length);
  }
  return true;
}

/**
 * Kurzfassung für die Karten, neu geschrieben aus dem geprüften Wert: Steht ein Feld doppelt im Text, zählt beim
 * Prüfen nur das letzte, die KI läse beide. Null, wenn sie nicht genau die Form aus dem Vertrag hat.
 */
export function briefOf(text: string, { karten }: Contract): string | null {
  const value = parsed(text);
  return karten && fits(value, karten.brief) ? JSON.stringify(value) : null;
}
