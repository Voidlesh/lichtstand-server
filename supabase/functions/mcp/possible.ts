// Was das Schema nicht ausdrückt und auf dem iPhone sicher scheitern würde. Mengen, Skalen und Grenzen liest der Server
// aus dem Vertrag, hier steht keine Zahl aus der App. Kein Fehler wiederholt, was die KI geschickt hat.
import type { Json } from "../_shared/body.ts";
import type { Contract, ContractAction } from "../_shared/catalog.ts";
import { isExercise } from "./exercises.ts";
import { Refusal } from "./filter.ts";
import { mismatch } from "./mismatch.ts";

const DAY = 86_400_000;

type Limits = Contract["aktionen"]["limits"];

/** `args` passen schon zum Schema der Aktion. */
export function requirePossible(
  { variants }: Pick<ContractAction, "variants">,
  args: Json,
  { aktionen: { journal_tags, limits } }: Contract,
  now = Date.now(),
): void {
  // Zu eigenen Einträgen (`custom-…`) kennt nur das iPhone die Skala.
  const tag = args.value === null ? undefined : journal_tags.find(({ id }) => id === args.tag_id);
  const problem = (variants && mismatch(args, { anyOf: variants })) ??
    (tag && mismatch(args.value, tag.value, "value")) ??
    (Array.isArray(args.weeks) && planProblem(args, args.weeks, limits));
  if (problem) throw new Refusal(problem);
  check(args, "", "", limits, now);
}

function planProblem(args: Json, weeks: { units: unknown[] }[], limits: Limits): string | null {
  const units = weeks.reduce((sum, week) => sum + week.units.length, 0);
  const problem = units > limits.plan_units_per_call
    ? `Höchstens ${limits.plan_units_per_call} verschiedene Einheiten, das sind ${units}.`
    // Die App zählt die Bytes des JSON.
    : new TextEncoder().encode(JSON.stringify(args)).length > limits.plan_characters
    ? `Der Plan ist zu lang, höchstens ${limits.plan_characters} Zeichen als JSON.`
    : null;
  return problem && `weeks: ${problem} Fasse gleiche Wochen mit repeat zusammen.`;
}

function check(value: unknown, path: string, field: string, limits: Limits, now: number): void {
  if (Array.isArray(value)) value.forEach((item, at) => check(item, `${path}[${at}]`, field, limits, now));
  else if (typeof value === "object" && value !== null) {
    for (const [name, content] of Object.entries(value)) {
      check(content, path ? `${path}.${name}` : name, name, limits, now);
    }
  } else if (typeof value === "string") {
    const problem = problemOf(value, field, limits, now);
    if (problem) throw new Refusal(`${path}: ${problem}`);
  }
}

function problemOf(text: string, field: string, limits: Limits, now: number): string | null {
  if (field === "date" || field === "start") {
    const day = new Date(`${text}T00:00:00Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) {
      return "Diesen Tag gibt es nicht.";
    }
    // Der Server kennt die Zeitzone nicht. Beim iPhone kann heute auch gestern oder morgen sein, dort entscheidet es.
    const ahead = (day.getTime() - now + now % DAY) / DAY;
    if (field === "start") {
      if (day.getUTCDay() !== 1) return "Ein Plan beginnt an einem Montag.";
      // Frühestens der Montag der laufenden Woche. Ist beim iPhone noch Sonntag, liegt der 7 Tage zurück.
      if (ahead < -7) {
        return "Der Tag liegt in einer vergangenen Woche, frühestens geht der Montag dieser Woche.";
      }
      const most = limits.plan_start_days_ahead;
      return ahead > most + 1 ? `Der Tag liegt mehr als ${most} Tage voraus.` : null;
    }
    if (ahead > 2) return "Der Tag liegt in der Zukunft.";
    return ahead < -limits.oldest_days - 1
      ? `Der Tag liegt mehr als ${limits.oldest_days} Tage zurück.`
      : null;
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
