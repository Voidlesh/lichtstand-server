// Sagt der KI, welche Stelle nicht zum Vertrag passt und was dort erwartet wird. Nie, was sie geschickt hat, auch keine
// unbekannten Feldnamen.
import { fits, type Schema } from "../_shared/schema.ts";

/** Null, wenn alles passt. */
export function mismatch(value: unknown, schema: Schema, path = ""): string | null {
  if (fits(value, schema)) return null;
  const at = (problem: string) => path ? `${path}: ${problem}` : problem;

  if (schema.anyOf) {
    const objects = schema.anyOf.filter(({ type }) => type === "object");
    if (!isObject(value) || objects.length === 0) return at(`erwartet ${expected(schema)}`);
    // Das Feld, an dem sich die Formen unterscheiden: `type` bei Planänderungen, `kind` bei Getränken.
    const key = Object.keys(objects[0]!.properties!).find((name) =>
      objects.every(({ properties }) => properties![name]?.enum?.length === 1)
    );
    if (!key) return at(`erwartet ${expected(schema)}`);
    const chosen = objects.find(({ properties }) => fits(value[key], properties![key]!));
    if (chosen) return mismatch(value, chosen, path);
    const kinds = objects.flatMap(({ properties }) => properties![key]!.enum!);
    return `${join(path, key)}: erwartet eines von ${kinds.join(", ")}`;
  }
  if (schema.type === "object" && isObject(value)) {
    const { properties = {}, required = [] } = schema;
    const missing = required.find((name) => !Object.hasOwn(value, name));
    if (missing) return `${join(path, missing)}: fehlt, erwartet ${expected(properties[missing]!)}`;
    for (const [name, content] of Object.entries(value)) {
      if (!Object.hasOwn(properties, name)) {
        const known = Object.keys(properties);
        return at(
          `unbekanntes Feld, ${known.length > 0 ? `erlaubt: ${known.join(", ")}` : "erlaubt ist keines"}`,
        );
      }
      const problem = mismatch(content, properties[name]!, join(path, name));
      if (problem) return problem;
    }
  }
  if (schema.type === "array" && Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const problem = mismatch(item, schema.items!, `${path}[${index}]`);
      if (problem) return problem;
    }
  }
  return at(`erwartet ${expected(schema)}`);
}

const join = (path: string, name: string) => path ? `${path}.${name}` : name;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function expected(schema: Schema): string {
  const what = shape(schema);
  return schema.description ? `${what} (${schema.description})` : what;
}

function shape({ type, anyOf, enum: choices, pattern, ...limits }: Schema): string {
  if (anyOf) return anyOf.map(shape).join(" oder ");
  if (choices) return `eines von ${choices.join(", ")}`;
  switch (type) {
    case "integer":
      return `ganze Zahl${range(limits.minimum, limits.maximum)}`;
    case "number":
      return `Zahl${range(limits.minimum, limits.maximum)}`;
    case "string":
      return pattern
        ? `Text der Form ${pattern}`
        : `Text mit${range(limits.minLength, limits.maxLength)} Zeichen`;
    case "array":
      return `Liste mit${range(limits.minItems, limits.maxItems)} Einträgen`;
    case "boolean":
      return "true oder false";
    case "null":
      return "null";
    default:
      return "Objekt";
  }
}

function range(from?: number, to?: number): string {
  if (from !== undefined && to !== undefined) return ` ${from} bis ${to}`;
  if (to !== undefined) return ` höchstens ${to}`;
  return from !== undefined ? ` mindestens ${from}` : "";
}
