// Lässt aus der App nur durch, was der Vertrag beschreibt. Alles Unbekannte gilt als privat.
// Zyklus, Laborwerte, Blutzucker und Blutdruck haben dort kein Feld, `illness` und `pain` hier keine Kennung.
import type { Contract } from "../_shared/catalog.ts";

/**
 * Was die Antworten der Aktionen enthalten, Fassung 1 des Vertrags aber noch nicht nennt
 * (gelesen aus ActionReader und ActionEngine der App). Steht es im Vertrag, entfällt es hier.
 */
const REPLY_FIELDS = [
  "areas",
  "changes",
  "from",
  "kinds",
  "mean",
  "note",
  "plan_id",
  "state",
  "summary",
  "to",
  "total",
];

/** Mitgelieferte Einträge des Journals, ohne `illness` und `pain`: Beschwerden deutet der Assistent nicht. */
const JOURNAL_TAGS = [
  "alcohol",
  "cold-shower",
  "cool-bedroom",
  "creatine",
  "earplugs",
  "late-caffeine",
  "late-meal",
  "late-training",
  "magnesium",
  "meditation",
  "melatonin",
  "mood",
  "morning-light",
  "reading",
  "sauna",
  "screen-in-bed",
  "smoking",
  "social",
  "soreness",
  "stress-day",
  "stretching",
  "travel",
  "vitamin-d",
];

/** Kennung, die die App selbst vergibt: UUID, deren erste 8 Zeichen, oder ein eigener Eintrag. */
const OWN_ID = /^([0-9a-f]{8}|(custom-)?[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** Fehlermeldungen der App sind ein kurzer Satz. */
const MAX_ERROR_TEXT = 500;

type Json = Record<string, unknown>;

interface Vocabulary {
  fields: Set<string>;
  /** Feld mit fester Auswahl → erlaubte Werte. */
  choices: Map<string, Set<unknown>>;
  ids: Set<unknown>;
}

const vocabularies = new WeakMap<Contract, Vocabulary>();

function vocabularyOf(contract: Contract): Vocabulary {
  const known = vocabularies.get(contract);
  if (known) return known;
  const { areas } = contract.bereiche;
  const fields = new Set([...REPLY_FIELDS, ...Object.keys(areas)]);
  const choices = new Map<string, Set<unknown>>();
  const visit = (schema: Json) => {
    for (const [name, field] of Object.entries((schema.properties ?? {}) as Record<string, Json>)) {
      fields.add(name);
      if (Array.isArray(field.enum)) {
        choices.set(name, new Set([...choices.get(name) ?? [], ...field.enum]));
      }
      visit(field);
    }
    if (schema.items) visit(schema.items as Json);
  };
  Object.values(areas).forEach(visit);
  for (const exercise of contract.uebungen) Object.keys(exercise).forEach((name) => fields.add(name));
  choices.set("equipment", new Set(contract.uebungen.map(({ equipment }) => equipment)));
  // In den Wochen von get_workouts sind die Sportarten selbst die Feldnamen.
  for (const kind of choices.get("kind") ?? []) fields.add(kind as string);

  const vocabulary = {
    fields,
    choices,
    ids: new Set([...JOURNAL_TAGS, ...contract.uebungen.map(({ id }) => id)]),
  };
  vocabularies.set(contract, vocabulary);
  return vocabulary;
}

/** Freie Texte wie `name`, `title` und `note` werden nicht durchsucht: „Glucosesirup“ ist ein Lebensmittel. */
function isDescribed(value: object, { fields, choices, ids }: Vocabulary): boolean {
  const open: unknown[] = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (typeof next !== "object" || next === null) continue;
    if (Array.isArray(next)) {
      for (const item of next) open.push(item);
      continue;
    }
    for (const [name, content] of Object.entries(next)) {
      if (!fields.has(name)) return false;
      if (name === "id" || name === "revision" || name.endsWith("_id")) {
        if (typeof content !== "string" || !(OWN_ID.test(content) || ids.has(content))) return false;
      }
      const allowed = choices.get(name);
      if (allowed && !allowed.has(content)) return false;
      open.push(content);
    }
  }
  return true;
}

function parsedObject(text: string): object | null {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Ergebnis eines Werkzeugs: ein Objekt nach Vertrag oder die kurze Meldung, warum es nicht ging. */
export function isAllowedResult(content: string, isError: boolean, contract: Contract): boolean {
  const value = parsedObject(content);
  if (value) return isDescribed(value, vocabularyOf(contract));
  return isError && content.length <= MAX_ERROR_TEXT;
}

/** Textblock der App vor der ersten Frage. Geprüft wird die Übersicht darin: JSON als ganzer Block oder in einer Zeile. */
export function isAllowedContext(text: string, contract: Contract): boolean {
  return [text, ...text.split("\n")].every((part) =>
    ["{}", "[]"].every(([open, close]) => {
      const value = parsedObject(part.slice(part.indexOf(open!), part.lastIndexOf(close!) + 1));
      return value === null || isDescribed(value, vocabularyOf(contract));
    })
  );
}
