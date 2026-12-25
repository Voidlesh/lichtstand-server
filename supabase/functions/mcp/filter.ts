// Schneidet aus einem Bereich, was ein Werkzeug antwortet. Der Inhalt ist schon der, den dasselbe Werkzeug in der App
// liefert, gerechnet wird hier nichts.
import type { StoredArea } from "../_shared/areas.ts";
import type { Json } from "../_shared/body.ts";
import { newestContract } from "../_shared/catalog.ts";

const MAX_CHARS = 60_000;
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

/**
 * Einflüsse, die nicht aus dem Journal stammen, mit den Namen aus `BioAlter.swift`. Alles andere gilt ohne Journal als
 * nicht freigegeben, auch ein Name, den der Server noch nicht kennt.
 */
export const MARKERS = [
  "Schlafdauer",
  "Schlafregelmäßigkeit",
  "Schritte",
  "Moderate Bewegung",
  "Intensive Bewegung",
  "Krafttraining",
  "VO₂max",
  "Ruhepuls",
  "Körperfett",
  "Magermasse",
];

const withoutJournal = (age: Json): Json => ({
  ...age,
  ...Array.isArray(age.markers) && { markers: age.markers.filter(({ name }) => MARKERS.includes(name)) },
});

const NOT_MEASURED = "Fehlende Werte wurden nicht gemessen, sie sind nicht 0.";
/** Statt `NOT_MEASURED`, wenn etwas gekürzt ist: Dann kann ein Wert fehlen, den es gibt. */
const MAYBE_CUT = "Fehlende Werte sind nicht 0.";
const UNITS = "Einheiten stehen im Feldnamen.";

/** Hinweise für die KI. Was die App dazu schickt, verwirft der Server: Es käme sonst als Anweisung an. */
const GUIDES: Record<string, string> = {
  sleep: "Eine Nacht zählt zu dem Tag, an dem man aufwacht. score 0 bis 100, höher ist besser. " +
    "need_min ist der persönliche Bedarf, debt_min das gewichtete Defizit der letzten 14 Nächte.",
  recovery: "score 0 bis 100, höher ist besser. parts sind die Bestandteile mit ihren Punkten.",
  load:
    "score 0 bis 100 wächst über den Tag, target_low bis target_high ist das Tagesziel. form ist fitness minus fatigue.",
  stress: "stress 0 bis 100, niedriger ist ruhiger. energy 0 bis 100, höher ist besser.",
  vitals: "usual ist der persönliche übliche Bereich. Keine Diagnose daraus ableiten.",
  training: "Einheiten ändern nur mit id und revision. weekday 1 ist Montag. done heißt erledigt.",
  nutrition: "Ein Tag ohne kcal wurde nicht eingetragen, er heißt nicht gefastet. goals sind die Tagesziele.",
  journal:
    "value: yes_no 1 oder 0, scale 1 bis 5, amount Menge. insights zeigen Unterschiede, keine Ursachen. not_shared zählt eigene, nicht freigegebene Einträge.",
  body: "Eine Schätzung aus Alltag, Schlaf und Fitness, keine Untersuchung. years negativ macht jünger.",
};

/** Ersetzt den Hinweis in `GUIDES`, wenn der Bereich gekürzt ist. Hier steht nie, etwas sei nicht eingetragen. */
const GUIDES_CUT: Record<string, string> = {
  nutrition: "Ein Tag ohne kcal oder ohne Mahlzeiten heißt nicht gefastet. goals sind die Tagesziele.",
};

const pick = (from: Json, names: string[]): Json =>
  Object.fromEntries(names.filter((name) => Object.hasOwn(from, name)).map((name) => [name, from[name]]));

/** Antwort als Text für die KI. `areas` enthält nur Bereiche, die diese Verbindung lesen darf. */
export function read(
  tool: string,
  args: Json,
  areas: Map<string, StoredArea>,
  now: number,
  { readsJournal = true, pending = 0 } = {},
): string {
  if (areas.size === 0) throw new Refusal("Noch keine Werte. Bitte Lichtstand auf dem iPhone öffnen.");
  const stored = [...areas.values()];
  // Der älteste Stand zählt, sonst wirkten alte Werte frisch.
  const oldest = stored.reduce((a, b) => ageOf(a, now) >= ageOf(b, now) ? a : b);
  const minutes = Math.floor(ageOf(oldest, now) / 60_000);
  const cut = shortened(areas);
  const answer = (data: Json, note?: string, partial_day?: string) =>
    JSON.stringify(
      {
        as_of: oldest.data.as_of,
        age_minutes: minutes,
        // Dieser Tag war beim Übertragen noch nicht zu Ende. Steht er nicht in der Antwort, fehlt das Feld.
        ...partial_day && { partial_day },
        freshness_note: [freshness(minutes), nothingToday(areas, now)].filter(Boolean).join(" "),
        guide: [
          note || cut ? MAYBE_CUT : NOT_MEASURED,
          UNITS,
          ...pending > 0 ? ["pending_changes: So viele deiner Änderungen stehen noch nicht in data."] : [],
          ...partial_day ? ["partial_day ist noch nicht vollständig."] : [],
          ...[...areas].map(([name, area]) =>
            (note || isShortened(area)) && GUIDES_CUT[name] || GUIDES[name]
          ),
        ].join(" "),
        ...areas.size > 1 && {
          area_as_of: Object.fromEntries([...areas].map(([name, { data }]) => [name, data.as_of])),
        },
        ...(note || cut) && { note: [note, cut].filter(Boolean).join(" ") },
        ...pending > 0 && { pending_changes: pending },
        data,
      },
      (_, value) => typeof value === "string" ? withoutControls(value) : value,
    );

  if (tool === "get_overview") {
    const today = stored.map(({ data }) => data.today).sort().at(-1)!;
    const overview = {
      as_of: oldest.data.as_of,
      is_demo: false,
      today,
      areas: Object.fromEntries([...areas].map(([name, { data }]) => [name, data.overview])),
    };
    return bounded(answer(overview, undefined, today));
  }
  const { data } = oldest;
  if (tool === "get_body_age") {
    const age = pick(data, BODY_AGE);
    return bounded(answer(readsJournal && !oldest.journal_ended ? age : withoutJournal(age)));
  }
  if (tool === "get_plans") return bounded(answer(pick(data, ["plans", "routines"])));
  if (tool === "get_strength") return bounded(answer(strength(data, args.exercise_id)));

  const { list, keep } = BY_DAY[tool]!;
  const period = periodOf(args, data.today);
  const rows = (data[list] as Row[]).filter(({ date }) => period.from <= date && date <= period.to)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const build = (kept: Row[], note?: string) =>
    answer(
      { ...period, today: data.today, ...pick(data, keep), [list]: kept },
      note,
      kept.some(({ date }) => date === data.today) ? data.today : undefined,
    );
  return longestThatFits(rows, build);
}

const isShortened = ({ data }: StoredArea): boolean => data.is_shortened === true;

/** Was nicht mehr hineinpasste, lässt das iPhone weg und meldet es mit `is_shortened`. */
function shortened(areas: Map<string, StoredArea>): string | null {
  const names = [...areas].filter(([, area]) => isShortened(area)).map(([name]) => name);
  if (names.length === 0) return null;
  const where = areas.size > 1 ? ` bei ${names.join(", ")}` : "";
  return `Beim Übertragen gekürzt${where}: Ältere Einträge können fehlen. ` +
    "Das heißt nicht, dass damals nichts gemessen oder eingetragen wurde.";
}

/** Geht die Uhr des iPhones vor, zählt der Zeitpunkt der Übertragung. */
const sentAt = ({ data, updated_at }: StoredArea): number =>
  Math.min(Date.parse(data.as_of), Date.parse(updated_at));

const ageOf = (area: StoredArea, now: number): number => Math.max(0, now - sentAt(area));

/** Tag dieses Zeitpunkts dort, wo das iPhone beim Übertragen war. */
function dayAt(time: number, as_of: string): string {
  const [, sign, hours, minutes] = /([+-])(\d\d):(\d\d)$/.exec(as_of) ?? [, "+", "0", "0"];
  const offset = (Number(hours) * 60 + Number(minutes)) * 60_000;
  return new Date(time + (sign === "-" ? -offset : offset)).toISOString().slice(0, 10);
}

/** Sonst hielte die KI den letzten übertragenen Tag für heute. */
function nothingToday(areas: Map<string, StoredArea>, now: number): string | null {
  const missing = [...areas].filter(([, area]) =>
    dayAt(sentAt(area), area.data.as_of) < dayAt(now, area.data.as_of)
  ).map(([name]) => name);
  if (missing.length === 0) return null;
  const where = missing.length === areas.size ? "" : ` bei ${missing.join(", ")}`;
  return `Für heute ist noch nichts übertragen${where}.`;
}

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
  const { longest_period_days: longest } = newestContract().aktionen.limits;
  if (days > longest) throw new Refusal(`Höchstens ${longest} Tage auf einmal, das sind ${days}.`);
  return { from, to };
}

/** Das Muster im Vertrag lässt den 31. Februar zu. */
function isDay(value: unknown): boolean {
  const time = Date.parse(value as string);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function strength({ strength, is_shortened }: Json, exercise: unknown): Json {
  if (!strength && is_shortened === true) {
    throw new Refusal(
      "Die Kraftwerte passten beim letzten Übertragen nicht mehr hinein. Bitte in der App ansehen.",
    );
  }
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
