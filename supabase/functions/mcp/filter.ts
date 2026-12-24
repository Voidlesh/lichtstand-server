// Schneidet aus einem Bereich, was ein Werkzeug antwortet. Der Inhalt ist schon der, den dasselbe Werkzeug in der App
// liefert, gerechnet wird hier nichts.
import type { StoredArea } from "../_shared/areas.ts";
import type { Json } from "../_shared/body.ts";

const MAX_CHARS = 60_000;
const MAX_DAYS = 92;
const DAY_MS = 86_400_000;

/** Grund, den die KI dem Nutzer sagen kann. */
export class Refusal extends Error {
  constructor(readonly text: string) {
    super("refusal");
  }
}

type Row = { date: string };

/** Welche Liste nach Tagen geordnet ist und was unverändert dazugehört. */
const BY_DAY: Record<string, { list: string; keep: string[] }> = {
  get_sleep: { list: "days", keep: [] },
  get_recovery: { list: "days", keep: [] },
  get_load: { list: "days", keep: [] },
  get_stress: { list: "days", keep: [] },
  get_vitals: { list: "days", keep: [] },
  get_nutrition: { list: "days", keep: [] },
  get_workouts: { list: "workouts", keep: [] },
  get_journal: { list: "entries", keep: ["tags", "insights", "not_shared"] },
};

const BODY_AGE = [
  "age_years",
  "biological_age",
  "calculated_on",
  "confidence_pct",
  "markers",
  "next_update",
  "week_change_years",
];

const pick = (from: Json, names: string[]): Json =>
  Object.fromEntries(names.filter((name) => Object.hasOwn(from, name)).map((name) => [name, from[name]]));

/** Antwort als Text für die KI. `areas` enthält nur Bereiche, die diese Verbindung lesen darf. */
export function read(tool: string, args: Json, areas: Map<string, StoredArea>, now: number): string {
  if (areas.size === 0) throw new Refusal("Noch keine Werte. Bitte Lichtstand auf dem iPhone öffnen.");
  const stored = [...areas.values()];
  // Der älteste Stand zählt, sonst wirkten alte Werte frisch.
  const oldest = stored.reduce((a, b) => ageOf(a, now) >= ageOf(b, now) ? a : b);
  const minutes = Math.floor(ageOf(oldest, now) / 60_000);
  const answer = (data: Json, note?: string) =>
    JSON.stringify(
      {
        as_of: oldest.data.as_of,
        age_minutes: minutes,
        // Der letzte übertragene Tag war beim Übertragen noch nicht zu Ende.
        today_is_partial: true,
        freshness_note: freshness(minutes),
        guide: guideOf(stored),
        ...note && { note },
        data,
      },
      (_, value) => typeof value === "string" ? withoutControls(value) : value,
    );

  if (tool === "get_overview") {
    return bounded(answer({
      as_of: oldest.data.as_of,
      is_demo: false,
      today: stored.map(({ data }) => data.today).sort().at(-1),
      areas: Object.fromEntries([...areas].map(([name, { data }]) => [name, data.overview])),
    }));
  }
  const { data } = oldest;
  if (tool === "get_body_age") return bounded(answer(pick(data, BODY_AGE)));
  if (tool === "get_plans") return bounded(answer(pick(data, ["plans", "routines"])));
  if (tool === "get_strength") return bounded(answer(strength(data, args.exercise_id)));

  const { list, keep } = BY_DAY[tool]!;
  const period = periodOf(args, data.today);
  const rows = (data[list] as Row[]).filter(({ date }) => period.from <= date && date <= period.to)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const build = (kept: Row[], note?: string) =>
    answer({ ...period, today: data.today, ...pick(data, keep), [list]: kept }, note);
  return longestThatFits(rows, build);
}

const ageOf = ({ data, updated_at }: StoredArea, now: number): number =>
  // Geht die Uhr des iPhones vor, zählt der Zeitpunkt der Übertragung.
  Math.max(0, now - Math.min(Date.parse(data.as_of), Date.parse(updated_at)));

function freshness(minutes: number): string {
  const days = Math.floor(minutes / 1440);
  if (days >= 1) {
    return `Achtung, die Werte sind ${days === 1 ? "einen Tag" : `${days} Tage`} alt. Sag das dazu.`;
  }
  const age = minutes < 120
    ? minutes === 1 ? "1 Minute" : `${minutes} Minuten`
    : `${Math.floor(minutes / 60)} Stunden`;
  return `Stand vom iPhone, ${age} alt. Neuere Werte kommen erst, wenn die App wieder läuft.`;
}

/** Jeder Bereich bringt eigene Hinweise mit, gemeinsame Sätze nur einmal. */
function guideOf(stored: StoredArea[]): string {
  return [...new Set(stored.flatMap(({ data }) => data.guide.split(/(?<=\.) /)))].join(" ");
}

function withoutControls(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ");
}

function periodOf(args: Json, today: string): { from: string; to: string } {
  const from = args.from as string;
  if (![args.from, args.to].every(isDay)) {
    throw new Refusal("Felder from und to: erwartet ein Datum als JJJJ-MM-TT.");
  }
  if (from > (args.to as string)) throw new Refusal("Feld from liegt nach to.");
  if (from > today) {
    throw new Refusal(`Für diese Tage gibt es noch keine Werte, die neuesten sind vom ${today}.`);
  }
  const to = (args.to as string) < today ? args.to as string : today;
  const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
  if (days > MAX_DAYS) throw new Refusal(`Höchstens ${MAX_DAYS} Tage auf einmal, das sind ${days}.`);
  return { from, to };
}

/** Das Muster im Vertrag lässt den 31. Februar zu. */
function isDay(value: unknown): boolean {
  const time = Date.parse(value as string);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function strength({ strength }: Json, exercise: unknown): Json {
  const all = (strength ?? { exercises: [] }) as { exercises: { exercise_id: string }[] };
  if (exercise === undefined) return all;
  return { exercises: all.exercises.filter(({ exercise_id }) => exercise_id === exercise) };
}

function bounded(text: string): string {
  if (text.length > MAX_CHARS) {
    throw new Refusal("Das ist zu viel für eine Antwort. Bitte in der App ansehen.");
  }
  return text;
}

/** Passt nicht alles hinein, fallen die ältesten Tage weg, und die KI erfährt es. */
function longestThatFits(rows: Row[], build: (kept: Row[], note?: string) => string): string {
  const all = build(rows);
  if (all.length <= MAX_CHARS) return all;
  let excess = all.length - MAX_CHARS + 200;
  let start = 0;
  while (excess > 0 && start < rows.length) excess -= JSON.stringify(rows[start++]).length + 1;
  // Ein Tag bleibt ganz oder fällt ganz weg.
  while (start < rows.length && rows[start]!.date === rows[start - 1]!.date) start++;
  const kept = rows.slice(start);
  if (kept.length === 0) return bounded(all);
  const first = kept[0]!.date;
  return bounded(
    build(kept, `Gekürzt: Tage vor ${first} fehlen hier. Frag sie in einem eigenen Zeitraum ab.`),
  );
}
