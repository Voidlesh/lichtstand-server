// Prüft Werte gegen den Vertrag. Erlaubt ist nur, was dort steht: Für Zyklus, Laborwerte, Blutzucker und Blutdruck
// gibt es kein Feld, eine Verbotsliste braucht es deshalb nicht.

/** Die Teile von JSON-Schema, die der Vertrag benutzt. Ein Test meldet jeden weiteren. */
export interface Schema {
  /** Fehlt nur neben `anyOf`. */
  type?: string;
  anyOf?: Schema[];
  description?: string;
  enum?: unknown[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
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
export function fits(value: unknown, schema: Schema, hidden: ReadonlySet<string> = new Set()): boolean {
  if (schema.anyOf) return schema.anyOf.some((one) => fits(value, one, hidden));
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "integer":
    case "number":
      if (typeof value !== "number") return false;
      if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) return false;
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
