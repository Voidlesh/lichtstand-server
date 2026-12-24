// Lässt aus der App nur durch, was der Vertrag beschreibt. Zyklus, Laborwerte, Blutzucker und Blutdruck haben
// dort kein Feld. `illness` und `pain` sind nur für die eigene KI lesbar (`readable_by`).
import type { Contract } from "../_shared/catalog.ts";

/** Die Teile von JSON-Schema, die der Vertrag für Antworten benutzt. Ein Test meldet jeden weiteren. */
interface Schema {
  type: string;
  description?: string;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  minItems?: number;
  maxItems?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
}

/**
 * Unbekannte Felder gelten immer als Fehler. Freie Texte wie `name` und `summary` werden nur auf ihre Länge
 * geprüft, nicht durchsucht: „Glucosesirup“ ist ein Lebensmittel.
 */
function fits(value: unknown, schema: Schema, hidden: Set<string>): boolean {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "boolean":
      return typeof value === "boolean";
    case "integer":
    case "number":
      if (typeof value !== "number" || value < (schema.minimum ?? -Infinity)) return false;
      return schema.type === "number" || Number.isInteger(value);
    case "string": {
      if (typeof value !== "string") return false;
      // JSON-Schema zählt Codepunkte.
      const length = [...value].length;
      if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) return false;
      return !schema.pattern || (new RegExp(schema.pattern, "u").test(value) && !hidden.has(value));
    }
    case "array": {
      const { items } = schema;
      if (!Array.isArray(value) || !items) return false;
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false;
      return value.every((item) => fits(item, items, hidden));
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const { properties = {}, required = [] } = schema;
      return required.every((name) => Object.hasOwn(value, name)) &&
        Object.entries(value).every(([name, content]) =>
          Object.hasOwn(properties, name) && fits(content, properties[name]!, hidden)
        );
    }
    default:
      return false;
  }
}

function hiddenTags({ aktionen }: Contract): Set<string> {
  const hidden = aktionen.journal_tags.filter(({ readable_by }) => !readable_by.includes("assistant"));
  return new Set(hidden.map(({ id }) => id));
}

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
  const hidden = hiddenTags(contract);
  return [resultOf(action, contract), contract.aktionen.failure as unknown as Schema]
    .some((schema) => schema !== undefined && fits(value, schema, hidden));
}

/**
 * Textblock der App vor der ersten Frage. JSON darin, als ganzer Block oder in einer Zeile, muss die Übersicht
 * sein. JSON ohne Feldnamen („[1]“ in einer Notiz) ist nur Text.
 */
export function isAllowedContext(text: string, contract: Contract): boolean {
  const overview = resultOf("get_overview", contract);
  const hidden = hiddenTags(contract);
  return [text, ...text.split("\n")].every((part) =>
    ["{}", "[]"].every(([open, close]) => {
      const json = part.slice(part.indexOf(open!), part.lastIndexOf(close!) + 1);
      if (!/"\s*:/.test(json)) return true;
      const value = parsed(json);
      return value === undefined || (overview !== undefined && fits(value, overview, hidden));
    })
  );
}
