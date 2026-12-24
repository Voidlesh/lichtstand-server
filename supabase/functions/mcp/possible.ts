// Was das Schema nicht ausdrückt und auf dem iPhone sicher scheitern würde. Mengen und Skalen gehören in den Vertrag,
// hier steht keine Zahl aus der App. Kein Fehler wiederholt, was die KI geschickt hat.
import type { Json } from "../_shared/body.ts";
import { isExercise } from "./exercises.ts";
import { Refusal } from "./filter.ts";

const DAY = 86_400_000;

export function requirePossible(args: Json, now = Date.now()): void {
  check(args, "", "", now);
}

function check(value: unknown, path: string, field: string, now: number): void {
  if (Array.isArray(value)) value.forEach((item, at) => check(item, `${path}[${at}]`, field, now));
  else if (typeof value === "object" && value !== null) {
    for (const [name, content] of Object.entries(value)) {
      check(content, path ? `${path}.${name}` : name, name, now);
    }
  } else if (typeof value === "string") {
    const problem = problemOf(value, field, now);
    if (problem) throw new Refusal(`${path}: ${problem}`);
  }
}

function problemOf(text: string, field: string, now: number): string | null {
  if (field === "date" || field === "start") {
    const day = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) {
      return "Diesen Tag gibt es nicht.";
    }
    if (field === "start") return day.getUTCDay() === 1 ? null : "Ein Plan beginnt an einem Montag.";
    // Der Server kennt die Zeitzone nicht. Bis übermorgen entscheidet das iPhone.
    return day.getTime() > now - now % DAY + 2 * DAY ? "Der Tag liegt in der Zukunft." : null;
  }
  if (field === "exercise_id" && !text.startsWith("eigen-") && !isExercise(text)) {
    return "Diese Übung gibt es nicht. Kennungen stehen in search_exercises.";
  }
  if (hasHidden(text)) return "Zeilenumbrüche, Steuerzeichen und versteckte Zeichen sind nicht erlaubt.";
  return hasVisible(text) ? null : "Der Text braucht mindestens ein sichtbares Zeichen.";
}

/**
 * Gilt wörtlich auch für die App (07, Abschnitt 9). Zeichen der Klasse VS können beliebigen Text verstecken. Erlaubt ist
 * nur U+FE0F, wo es ein Emoji ausmacht. U+200D brauchen Emojis und manche Schriften. Halbe Bildzeichen machten auf dem
 * iPhone die ganze Liste unlesbar.
 */
function hasHidden(text: string): boolean {
  const rest = text.replace(/[0-9#*]\uFE0F\u20E3/gu, "").replace(/(?![0-9#*])(\p{Emoji})\uFE0F/gu, "$1")
    .replaceAll("\u200D", "");
  return /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Variation_Selector}]/u.test(rest);
}

/** U+2800 ist ein leeres Muster der Blindenschrift, U+3164 gilt als Default_Ignorable. */
const hasVisible = (text: string) => /[^\s\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
