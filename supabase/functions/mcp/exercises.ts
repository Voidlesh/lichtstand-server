// Suche in der Übungsbibliothek der App (vertrag/<Nummer>/uebungen.json). Einfacher als in der App: ohne Zweitnamen
// und Tippfehler. Dafür zählt auch die englische Kennung.
import { EXERCISES } from "../../../vertrag/uebungen.ts";
import type { Json } from "../_shared/body.ts";

interface Exercise {
  id: string;
  name: string;
  equipment: string;
  is_timed: boolean;
  muscles: string[];
  secondary_muscles: string[];
}

const LIMIT = 20;

/** Wie `Muscle.name` und `Equipment.name` in der App, nur zum Suchen. Die Antwort nennt Kennungen. */
export const MUSCLES: Record<string, string> = {
  chest: "Brust",
  upperBack: "Oberer Rücken",
  lats: "Latissimus",
  lowerBack: "Unterer Rücken",
  shoulders: "Schultern",
  biceps: "Bizeps",
  triceps: "Trizeps",
  forearms: "Unterarme",
  abs: "Bauch",
  obliques: "Seitlicher Bauch",
  glutes: "Gesäß",
  quads: "Oberschenkel vorn",
  hamstrings: "Oberschenkel hinten",
  adductors: "Adduktoren",
  calves: "Waden",
};
const EQUIPMENT: Record<string, string> = {
  barbell: "Langhantel",
  dumbbell: "Kurzhantel",
  machine: "Maschine",
  cable: "Kabelzug",
  bodyweight: "Körpergewicht",
  kettlebell: "Kettlebell",
  band: "Widerstandsband",
  other: "Anderes Gerät",
};

const words = (text: string): string[] =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("ß", "ss").split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Einzahl zu üblichen Mehrzahlen und „ue“ statt „ü“, sonst fände „Kniebeugen“ nichts. */
function spellings(word: string): string[] {
  const plain = word.replace(/([aou])e/g, "$1");
  return [
    ...new Set(
      [word, plain].flatMap((form) => [form, form.length > 5 ? form.replace(/(en|n|e|s)$/, "") : form]),
    ),
  ];
}

const LIBRARY = (Object.values(EXERCISES).at(-1) as Exercise[]).map((exercise) => {
  const muscles = [...exercise.muscles, ...exercise.secondary_muscles];
  return {
    exercise,
    name: words(exercise.name),
    other: words(
      [exercise.id, EQUIPMENT[exercise.equipment], ...muscles, ...muscles.map((id) => MUSCLES[id])].join(" "),
    ),
  };
}).sort((a, b) => a.exercise.name.localeCompare(b.exercise.name, "de"));

const TIMED = new Map(LIBRARY.map(({ exercise }) => [exercise.id, exercise.is_timed]));
export const isExercise = (id: string): boolean => TIMED.has(id);
/** Ob sie nach Zeit zählt. Undefined bei eigenen Übungen, die kennt nur das iPhone. */
export const isTimed = (id: string): boolean | undefined => TIMED.get(id);

/** Kleiner ist besser, null passt nicht: genauer Name, alle Wörter im Namen, sonst irgendwo, zuletzt mitten im Wort. */
function rank({ name, other }: (typeof LIBRARY)[number], query: string[]): number | null {
  if (name.join(" ") === query.join(" ")) return 0;
  let worst = 1;
  for (const word of query) {
    const forms = spellings(word);
    const starts = (list: string[]) => list.some((entry) => forms.some((form) => entry.startsWith(form)));
    const inside = word.length > 3 &&
      [...name, ...other].some((entry) => forms.some((form) => entry.includes(form)));
    const found = starts(name) ? 1 : starts(other) ? 2 : inside ? 3 : null;
    if (found === null) return null;
    worst = Math.max(worst, found);
  }
  return worst;
}

export function search({ query, muscle, equipment }: Json): Json {
  const typed = words(query as string);
  const found = LIBRARY.flatMap((entry) => {
    const { exercise } = entry;
    if (equipment !== undefined && exercise.equipment !== equipment) return [];
    if (
      muscle !== undefined && ![...exercise.muscles, ...exercise.secondary_muscles].includes(muscle as string)
    ) {
      return [];
    }
    const place = typed.length > 0 ? rank(entry, typed) : null;
    return place === null ? [] : [{ place, exercise }];
  }).sort((a, b) => a.place - b.place);
  const exercises = found.slice(0, LIMIT).map(({ exercise: { id, name, equipment, is_timed, muscles } }) => ({
    id,
    name,
    equipment,
    is_timed,
    muscles,
  }));
  return { exercises, total: found.length };
}
