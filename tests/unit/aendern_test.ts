// Änderungen der eigenen KI ohne Stapel: Angaben gegen den Vertrag, Werkzeuge je Recht, Texte zu jedem Zustand.
import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import type { AreaData, StoredArea } from "../../supabase/functions/_shared/areas.ts";
import type { Json } from "../../supabase/functions/_shared/body.ts";
import { assistantTools, type Contract, newestContract } from "../../supabase/functions/_shared/catalog.ts";
import { canonical, REPORTS } from "../../supabase/functions/_shared/changes.ts";
import { fits, type Schema } from "../../supabase/functions/_shared/schema.ts";
import { isAllowedResult } from "../../supabase/functions/ai/results.ts";
import { REASONS, shown } from "../../supabase/functions/mcp/changes.ts";
import { read, Refusal } from "../../supabase/functions/mcp/filter.ts";
import { mismatch } from "../../supabase/functions/mcp/mismatch.ts";
import { requirePossible } from "../../supabase/functions/mcp/possible.ts";
import { toolOf, toolsFor } from "../../supabase/functions/mcp/mcp.ts";
import { AREAS } from "../../vertrag/bereiche.ts";
import { CONTRACTS } from "../../vertrag/fassungen.ts";

const contract = newestContract();
const NUMBER = contract.aktionen.contract;
const HELD: Record<number, Contract> = CONTRACTS;
const ALL = Object.keys(AREAS[NUMBER as keyof typeof AREAS].areas);
const { calls } = JSON.parse(
  Deno.readTextFileSync(new URL(`../../vertrag/${NUMBER}/beispiele/aufrufe.json`, import.meta.url)),
) as { calls: { name: string; input: Json; valid: boolean }[] };
const schemaOf = (name: string) =>
  contract.aktionen.actions.find(({ id }) => id === name)!.schema as unknown as Schema;

Deno.test("Aufrufe: Jedes Beispiel des Vertrags wird angenommen oder abgelehnt wie vorgesehen", () => {
  for (const { name, input, valid } of calls) {
    assertEquals(fits(input, schemaOf(name)), valid, `${name} ${JSON.stringify(input)}`);
  }
});

Deno.test("Aufrufe: ein fremdes Feld an keiner Stelle, auch nicht in den Zeilen einer Planänderung", () => {
  const places = (value: unknown): Json[] => {
    if (typeof value !== "object" || value === null) return [];
    const inner = Object.values(value).flatMap(places);
    return Array.isArray(value) ? inner : [value as Json, ...inner];
  };
  let tried = 0;
  for (const { name, input, valid } of calls) {
    if (!valid) continue;
    for (const place of places(input)) {
      for (
        const field of ["cycle", "lab_results", "blood_glucose", "blood_pressure", "note", "constructor"]
      ) {
        Object.defineProperty(place, field, { value: 1, enumerable: true, configurable: true });
        assertFalse(fits(input, schemaOf(name)), `${name}.${field}`);
        delete place[field];
        tried++;
      }
    }
  }
  assert(tried > 150, String(tried));
});

Deno.test("anyOf und null: genau eine der Formen, nichts dazwischen", () => {
  const edit = (change: Json) => fits({ plan_id: "9f8e7d6c", edits: [change] }, schemaOf("change_plan"));
  assert(edit({ type: "remove_week", week: 4 }));
  assertFalse(edit({ type: "add_week", week: 4 }), "Feld einer anderen Form");
  assertFalse(edit({ type: "delete_all" }));
  const value = (value: unknown) =>
    fits({ tag_id: "mood", date: "2026-06-17", value }, schemaOf("set_journal_entry"));
  assertEquals([4, null, "4", -1, true, undefined].map(value), [true, true, false, false, false, false]);
});

Deno.test("Werkzeuge: Schreibrecht je Bereich, ohne eines gibt es keine Spur davon", () => {
  const tools = (write_areas: string[], areas = ALL) =>
    toolsFor({ areas, write_areas }, contract).filter(({ kind, access }) =>
      kind === "write" || access === "own_changes"
    ).map(({ id }) => id);
  assertEquals(tools([]), []);
  // Diagramm und Gedächtnis gehören dem Assistenten in der App, auch mit allen Rechten.
  for (const held of Object.values(HELD)) {
    const all = toolsFor({ areas: ALL, write_areas: ALL }, held).map(({ id }) => id);
    for (const id of ["show_chart", "remember", "forget"]) assertFalse(all.includes(id), id);
  }
  assertEquals(new Set(tools(["journal"])), new Set(["get_changes", "set_journal_entry", "undo_change"]));
  assertEquals(
    new Set(tools(["nutrition"])),
    new Set(["get_changes", "log_drink", "log_meal", "undo_change"]),
  );
  assertEquals(
    new Set(tools(["training"])),
    new Set([
      "get_changes",
      "log_workout",
      "save_routine",
      "create_plan",
      "change_plan",
      "set_plan_status",
      "undo_change",
    ]),
  );
  // Neue Zugänge im Vertrag sind erst sichtbar, wenn der Server sie kennt.
  const [first] = contract.aktionen.actions;
  const future = { ...first!, access: "phone_only", channels: ["mcp"] };
  const changed = { ...contract, aktionen: { ...contract.aktionen, actions: [future] } };
  assertEquals(toolsFor({ areas: ALL, write_areas: ALL }, changed), []);
});

const PROPOSED =
  "Kommt state: shown_to_user zurück, ist es nur vorgeschlagen und noch nicht geschehen: Die Person entscheidet.";

Deno.test("Beschreibungen: Der Satz zu shown_to_user steht beim Assistenten genau einmal", () => {
  const described = (number: number) =>
    Object.fromEntries(assistantTools(HELD[number]!).map(({ name, description }) => [name, description!]));
  const first = ["log_drink", "set_journal_entry", "log_workout", "forget"];
  const waiting: Record<number, string[]> = {
    3: first,
    4: first,
    5: [...first, "save_routine", "undo_change", "save_check_in", "delete_check_in"],
    6: first,
    7: first,
  };
  for (const number of [3, 4, 5, 6, 7]) {
    for (const [name, text] of Object.entries(described(number))) {
      const expected = waiting[number]!.includes(name) ? 2 : 1;
      assertEquals(text.split(PROPOSED).length, expected, `${number} ${name}`);
    }
  }
  // Fassung 1 bis 3 haben das Feld nicht, dort bleibt die Beschreibung, wie sie im Vertrag steht.
  for (const number of [1, 2, 3]) {
    for (const { id, summary, channels } of HELD[number]!.aktionen.actions) {
      if (channels.includes("assistant")) assertEquals(described(number)[id], summary, `${number} ${id}`);
    }
  }
  // Für den Assistenten ändert sich von 3 auf 4 nur der Text der Rücknahme.
  assertEquals({ ...described(4), undo_change: "" }, { ...described(3), undo_change: "" });
});

Deno.test("Beschreibungen: Eine verbundene KI liest nichts, was nur für den Assistenten gilt", () => {
  const openIn = (held: Contract) => toolsFor({ areas: ALL, write_areas: ALL }, held);
  const noted = (number: number) =>
    openIn(HELD[number]!).filter(({ assistant_note }) => assistant_note).length;
  assertEquals([3, 4, 5, 6, 7].map(noted), [0, 3, 8, 3, 3]);
  const open = [4, 5, 6, 7].flatMap((number) => openIn(HELD[number]!));
  for (const action of open) {
    const tool = JSON.stringify(toolOf(action));
    assertFalse(tool.includes("shown_to_user"), action.id);
    assertFalse(tool.includes("GEHEIM"), action.id);
    const future = { ...action, assistant_note: "GEHEIM-assistent", mcp_hint: "GEHEIM-unbekannt" };
    assertEquals(JSON.stringify(toolOf(future)), tool, action.id);
  }
});

Deno.test("Beschreibungen: Ein neues Feld im Vertrag fällt auf, bevor jemand es liest", () => {
  const known = [
    "id",
    "kind",
    "title",
    "summary",
    "assistant_note",
    "channels",
    "access",
    "area",
    "confirmation",
    "schema",
    "variants",
    "result",
  ];
  for (const [number, { aktionen }] of Object.entries(HELD)) {
    for (const action of aktionen.actions) {
      const unknown = Object.keys(action).filter((key) => !known.includes(key));
      assertEquals(
        unknown,
        [],
        `Vertrag ${number}, ${action.id}: Wer darf das lesen, Assistent oder eigene KI?`,
      );
    }
  }
});

Deno.test("Beschreibungen: „bestätigt“ steht nur, wo die Person immer gefragt wird", () => {
  /** Vertrag 4 verspricht es noch bei diesen dreien, Vertrag 5 nicht mehr. 6 und 7 entstanden daneben, auf Grundlage von 4. */
  const early = [4, 6, 7];
  const known = ["save_routine", "create_plan", "undo_change"];
  const wrong = (number: number, held: Contract) =>
    toolsFor({ areas: ALL, write_areas: ALL }, held).filter((action) =>
      action.kind === "write" && toolOf(action).description.includes("bestätigt")
    ).map(({ id }) => id).filter((id) =>
      id !== "log_meal" && !(early.includes(number) && known.includes(id))
    );
  for (const [number, held] of Object.entries(HELD)) {
    if (Number(number) >= 4) assertEquals(wrong(Number(number), held), [], `Vertrag ${number}`);
  }
  assertEquals(wrong(5, HELD[4]!), known, "derselbe Text fiele sonst auf");
});

Deno.test("Wartet: Der Server verspricht weder, dass die Person gefragt wird, noch, dass sie es nicht wird", () => {
  // Der ganze Wortlaut: Auch ein Zusatz fällt auf.
  assertEquals(shown("waiting", null), {
    state: "waiting_for_iphone",
    note: "Noch ist nichts geändert. Es geht weiter, sobald Lichtstand auf dem iPhone läuft. " +
      "Wenn nötig, fragt es dort die Person.",
  });
});

Deno.test("Jeder Grund, den das iPhone melden kann, hat einen Satz, und jeder Fehler des Vertrags ist dabei", () => {
  assertEquals(new Set(Object.values(REPORTS).flat()), new Set(Object.keys(REASONS)));
  const { error } =
    (contract.aktionen.failure as { properties: Record<string, { enum: string[] }> }).properties;
  for (const code of error!.enum) assert(REPORTS.rejected!.includes(code), code);
});

Deno.test("Gleiche Angaben in anderer Reihenfolge sind dieselbe Änderung, andere nicht", () => {
  assertEquals(
    canonical({ b: [1, { d: null, c: "x" }], a: 2 }),
    canonical({ a: 2, b: [1, { c: "x", d: null }] }),
  );
  assertFalse(canonical({ a: [1, 2] }) === canonical({ a: [2, 1] }));
  assertFalse(canonical({ a: "1" }) === canonical({ a: 1 }));
  assertFalse(canonical({ a: null }) === canonical({}));
});

Deno.test("Assistent: Der Hinweis auf ein doppeltes Training ist erlaubt, sonst nichts Neues", () => {
  const result = { summary: "Laufen, 45 Min. nachgetragen", change_id: "0a1b2c3d" };
  const allowed = (change: Json) =>
    isAllowedResult(JSON.stringify({ ...result, ...change }), "log_workout", [contract]);
  assert(allowed({ hint: "Zu dieser Zeit gab es schon ein Training." }));
  assertFalse(allowed({ hints: "x" }));
});

Deno.test("Biologisches Alter: ohne Journal nur bekannte Einflüsse, die nicht daraus stammen", () => {
  const data = JSON.parse(
    Deno.readTextFileSync(new URL(`../../vertrag/${NUMBER}/beispiele/bereich-body.json`, import.meta.url)),
  ) as AreaData;
  data.markers = ["Schlafdauer", "Alkohol", "Rauchen", "alkohol ", "Zigaretten", "VO₂max"].map((name) => ({
    name,
  }));
  const names = (readsJournal: boolean, journal_ended: boolean) => {
    const area: StoredArea = { data, updated_at: data.as_of, journal_ended };
    const text = read("get_body_age", {}, new Map([["body", area]]), Date.parse(data.as_of), {
      readsJournal,
    });
    return JSON.parse(text).data.markers.map(({ name }: Json) => name);
  };
  assertEquals(names(true, false).length, 6);
  for (const [reads, ended] of [[true, true], [false, false], [false, true]] as const) {
    assertEquals(names(reads, ended), ["Schlafdauer", "VO₂max"], `${reads} ${ended}`);
  }
});

const NOW = Date.UTC(2026, 11, 24, 13);
const { limits, journal_tags } = contract.aktionen;
const actionOf = (name: string) => contract.aktionen.actions.find(({ id }) => id === name)!;

/** Der Fehler oder null. Jetzt ist der 24.12.2026, 13 Uhr UTC. */
function problem(args: Json, name = "log_workout", now = NOW): string | null {
  try {
    requirePossible(actionOf(name), args, contract, now);
    return null;
  } catch (caught) {
    assert(caught instanceof Refusal);
    return caught.text;
  }
}

Deno.test("Tage: echt, bis übermorgen, ein Plan beginnt am Montag", () => {
  for (const date of ["2026-12-24", "2026-12-26"]) assertEquals(problem({ date }), null, date);
  assertEquals(problem({ date: "2024-02-29" }, "log_workout", Date.UTC(2024, 2, 1)), null);
  for (const date of ["2026-12-27", "2099-01-01"]) {
    assertEquals(problem({ date }), "date: Der Tag liegt in der Zukunft.");
  }
  for (const day of ["2026-02-31", "2026-02-29", "2026-04-31"]) {
    assertEquals(problem({ date: day }), "date: Diesen Tag gibt es nicht.");
    assertEquals(problem({ start: day }), "start: Diesen Tag gibt es nicht.");
  }
  assertEquals(problem({ start: "2027-01-04" }), null);
  assertEquals(problem({ start: "2026-12-24" }), "start: Ein Plan beginnt an einem Montag.");
});

/** So viele Tage nach heute. */
const day = (days: number, now = NOW) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);

Deno.test("Grenzen: Tage zurück und voraus wie im Vertrag, einen Tag Spielraum für die Zeitzone", () => {
  const { oldest_days, plan_start_days_ahead } = limits;
  assertEquals(problem({ date: day(-oldest_days - 1) }), null);
  assertEquals(
    problem({ date: day(-oldest_days - 2) }),
    `date: Der Tag liegt mehr als ${oldest_days} Tage zurück.`,
  );
  // Der letzte erlaubte Tag voraus ist ein Montag, wenn heute passend liegt.
  for (let shift = 0; shift < 7; shift++) {
    const now = NOW + shift * 86_400_000;
    for (const [ahead, fits] of [[plan_start_days_ahead + 1, true], [plan_start_days_ahead + 2, false]]) {
      const start = day(ahead as number, now);
      if (new Date(start).getUTCDay() !== 1) continue;
      const expected = fits ? null : `start: Der Tag liegt mehr als ${plan_start_days_ahead} Tage voraus.`;
      assertEquals(problem({ start }, "create_plan", now), expected);
    }
  }
});

Deno.test("Grenzen: Ein Plan beginnt frühestens am Montag der laufenden Woche, auch wenn sie beim iPhone noch läuft", () => {
  const past = "start: Der Tag liegt in einer vergangenen Woche, frühestens geht der Montag dieser Woche.";
  const at = (day: number) => Date.UTC(2026, 11, day, 5);
  const [monday, tuesday, sunday] = [at(21), at(22), at(27)] as const;
  for (
    const [now, start, expected] of [
      [monday, "2026-12-21", null],
      [monday, "2026-12-14", null],
      [monday, "2026-12-07", past],
      [tuesday, "2026-12-21", null],
      [tuesday, "2026-12-14", past],
      [sunday, "2026-12-21", null],
      [sunday, "2026-12-14", past],
    ] as const
  ) assertEquals(problem({ start }, "create_plan", now), expected, `${new Date(now).toISOString()} ${start}`);
});

Deno.test("Grenzen: Mengen je Getränk wie im Vertrag", () => {
  const { variants } = actionOf("log_drink");
  const drinks = variants!.map(({ properties }) => ({
    kind: properties!.kind!.enum![0] as string,
    ...properties!.amount as { minimum: number; maximum: number },
  }));
  assertEquals(drinks.map(({ kind }) => kind), schemaOf("log_drink").properties!.kind!.enum);
  for (const { kind, minimum, maximum } of drinks) {
    const say = (amount: number) => problem({ kind, amount, time: "08:15" }, "log_drink");
    assertEquals([minimum, maximum].map(say), [null, null], kind);
    for (const amount of [minimum - 0.5, maximum + 0.5]) {
      assertEquals(say(amount), `amount: erwartet Zahl ${minimum} bis ${maximum}`, kind);
    }
  }
});

Deno.test("Grenzen: Skala je Journal-Eintrag wie im Vertrag, leeren geht immer, Eigenes prüft das iPhone", () => {
  const say = (tag_id: string, value: unknown) =>
    problem({ tag_id, date: "2026-12-24", value }, "set_journal_entry");
  for (const { id, value: { minimum, maximum, type } } of journal_tags) {
    assertEquals([minimum, maximum, null].map((value) => say(id, value)), [null, null, null], id);
    const wrong = [minimum! - 1, maximum! + 1, ...type === "integer" ? [minimum! + 0.5] : []];
    const expected = `value: erwartet ${
      type === "integer" ? "ganze Zahl" : "Zahl"
    } ${minimum} bis ${maximum}`;
    for (const value of wrong) assertEquals(say(id, value), expected, id);
  }
  assertEquals(say("custom-0a1b2c3d-0000-4000-8000-000000000000", 250), null);
});

Deno.test("Grenzen: Einheiten und Länge eines Plans wie im Vertrag", () => {
  const { plan_units_per_call, plan_characters } = limits;
  const unit = { weekday: 1, title: "Lauf", kind: "running", minutes: 30 };
  const plan = (units: number, goal = "Kraft") => ({
    start: "2026-12-28",
    goal,
    weeks: [{ repeat: [2, 3], units: Array(units - 1).fill(unit) }, { units: [unit] }],
  });
  const say = (args: Json) => problem(args, "create_plan");
  assertEquals(say(plan(plan_units_per_call)), null);
  assertStringIncludes(
    say(plan(plan_units_per_call + 1)) ?? "",
    `Höchstens ${plan_units_per_call} verschiedene`,
  );
  // Bytes, nicht Buchstaben: So zählt die App.
  const rest = plan_characters - JSON.stringify(plan(2, "")).length;
  assertEquals(say(plan(2, "x".repeat(rest))), null);
  assertEquals(say(plan(2, "ä".repeat(rest / 2))), null);
  assertStringIncludes(say(plan(2, "x".repeat(rest + 1))) ?? "", `höchstens ${plan_characters} Zeichen`);
  assertStringIncludes(say(plan(2, "ä".repeat(rest / 2 + 1))) ?? "", `höchstens ${plan_characters} Zeichen`);
});

Deno.test("Grenzen: Jeder gültige Aufruf des Vertrags geht an seinem Tag durch", () => {
  // Was nur der Assistent hat, prüft allein das iPhone.
  const own = new Set(
    contract.aktionen.actions.filter(({ channels }) => channels.includes("mcp")).map(({ id }) => id),
  );
  for (const { name, input, valid } of calls) {
    if (valid && own.has(name)) {
      assertEquals(problem(input, name, Date.UTC(2026, 5, 17, 19)), null, JSON.stringify(input));
    }
  }
});

Deno.test("Grenzen: Aufbewahrung und Hinweise an die KI passen zum Vertrag", () => {
  // Gelöscht wird erst, wenn sich auf dem iPhone nichts mehr zurücknehmen lässt.
  const sql = Deno.readTextFileSync(
    new URL("../../supabase/migrations/0007_aenderungen.sql", import.meta.url),
  );
  const [, days] = /delete from public\.changes h .* interval '(\d+) days'/.exec(sql)!;
  assertEquals(Number(days), limits.undo_days);

  const data = JSON.parse(
    Deno.readTextFileSync(new URL(`../../vertrag/${NUMBER}/beispiele/bereich-journal.json`, import.meta.url)),
  ) as AreaData;
  const area: StoredArea = { data, updated_at: data.as_of, journal_ended: false };
  const { guide } = JSON.parse(
    read("get_journal", { from: data.today, to: data.today }, new Map([["journal", area]]), NOW),
  );
  const { minimum, maximum } = journal_tags.find(({ id }) => id === "mood")!.value;
  assertStringIncludes(guide, `scale ${minimum} bis ${maximum},`);
});

Deno.test("Übungen: aus der Bibliothek oder eigene", () => {
  const blocks = (exercise_id: string) => ({
    blocks: [{ exercise_id: "plank", seconds: 30 }, { exercise_id, reps: 8 }],
  });
  assertEquals(problem(blocks("barbell-bench-press")), null);
  assertEquals(problem(blocks("eigen-0a1b2c3d-0000-4000-8000-000000000000")), null);
  assertStringIncludes(
    problem(blocks("moon-press")) ?? "",
    "blocks[1].exercise_id: Diese Übung gibt es nicht.",
  );
});

Deno.test("Übungen: Halteübungen nach Zeit, alle anderen nach Wiederholungen, wie auf dem iPhone", () => {
  const own = "eigen-0a1b2c3d-0000-4000-8000-000000000000";
  const either = "blocks[0]: Gebraucht wird genau eines von reps und seconds, seconds nur bei Halteübungen.";
  for (
    const [exercise_id, amount, expected] of [
      ["plank", { seconds: 30 }, null],
      ["plank", { reps: 8 }, "blocks[0]: Das ist eine Halteübung, sie braucht seconds statt reps."],
      ["plank", { reps: 8, seconds: 30 }, either],
      ["barbell-bench-press", { reps: 8 }, null],
      [
        "barbell-bench-press",
        { seconds: 30 },
        "blocks[0]: Das ist keine Halteübung, sie braucht reps statt seconds.",
      ],
      ["barbell-bench-press", {}, either],
      // Eigene Übungen kennt nur das iPhone, genau eines von beiden braucht aber jede.
      [own, { reps: 8 }, null],
      [own, { seconds: 30 }, null],
      [own, {}, either],
      [own, { reps: 8, seconds: 30 }, either],
    ] as const
  ) {
    const args = { blocks: [{ exercise_id, ...amount }] };
    assertEquals(problem(args, "save_routine"), expected, JSON.stringify(args));
  }
});

Deno.test("Pläne: Wochen lückenlos und einmal belegt, mindestens eine Einheit, wie auf dem iPhone", () => {
  const most = schemaOf("create_plan").properties!.weeks!.maxItems!;
  const unit = { weekday: 1, title: "Lauf", kind: "running", minutes: 30 };
  /** Je Eintrag seine `repeat`, null ohne. */
  const say = (repeats: (number[] | null)[], units: Json[] = [unit]) =>
    problem({ weeks: repeats.map((repeat) => repeat ? { repeat, units } : { units }) }, "create_plan");
  const twice = (at: number) =>
    `weeks[${at}]: Eine Woche ist doppelt belegt. Jeder Eintrag belegt die nächste freie Woche und dazu die in repeat.`;
  const rest = Array.from({ length: most - 1 }, (_, at) => at + 2);

  for (const fits of [[null], [[1]], [[2, 3], null], [[3], null], [rest], Array(most).fill(null)]) {
    assertEquals(say(fits), null, JSON.stringify(fits));
  }
  assertEquals(say([[2], [2]]), twice(1));
  assertEquals(say([null, [1]]), twice(1));
  assertEquals(say([[2, 2]]), twice(0));
  assertEquals(say([[3]]), "weeks: Woche 2 fehlt.");
  assertEquals(say([[2, 5], null]), "weeks: Woche 4 fehlt.");
  assertEquals(say([rest, null]), `weeks[1]: Ein Plan hat höchstens ${most} Wochen.`);
  assertEquals(say([[2], null], []), "weeks: Der Plan enthält keine Einheit.");
  // Eine leere Woche neben einer vollen ist eine Pause.
  assertEquals(problem({ weeks: [{ units: [] }, { units: [unit] }] }, "create_plan"), null);
});

Deno.test("Pläne: Eine entfernte Einheit kommt in derselben Liste nicht noch einmal vor", () => {
  const long = "33cc44dd-4c49-4348-5453-54414e440001";
  const on = (type: string, unit_id = "33cc44dd") => ({
    ...{ type, unit_id, revision: "4b5a6978" },
    ...(type === "move" ? { week: 2, weekday: 3 } : type === "update" ? { minutes: 40 } : {}),
  });
  const say = (...edits: Json[]) => {
    assert(fits({ plan_id: "9f8e7d6c", edits }, schemaOf("change_plan")), JSON.stringify(edits));
    return problem({ edits }, "change_plan");
  };
  const gone = (at: number) => `edits[${at}]: Diese Einheit ist in dieser Liste schon entfernt.`;
  for (const type of ["remove", "move", "update"]) {
    assertEquals(say(on("remove"), on(type)), gone(1), type);
    assertEquals(say(on("remove"), { type: "add_week" }, on(type)), gone(2), type);
  }
  const added = { type: "add", week: 2, weekday: 3, title: "Lauf", kind: "running", minutes: 30 };
  for (
    const edits of [
      [on("move"), on("update"), on("remove")],
      [on("move"), on("move")],
      [on("remove"), on("remove", "55ee66ff"), on("move", "77aa88bb")],
      [on("remove"), added, added, { type: "rename", name: "Juli" }],
      // Ob das dieselbe Einheit ist, entscheidet das iPhone.
      [on("remove"), on("update", long)],
      [on("remove", long), on("remove")],
    ]
  ) assertEquals(say(...edits), null, JSON.stringify(edits));
  // Der nächste Aufruf beginnt von vorn.
  assertEquals([say(on("remove")), say(on("remove"))], [null, null]);
});

Deno.test("Pläne: Umbenennen und Ändern brauchen etwas zum Ändern", () => {
  const known = { type: "update", unit_id: "33cc44dd", revision: "4b5a6978" };
  const say = (edit: Json) => problem({ edits: [{ type: "add_week" }, edit] }, "change_plan");
  assertEquals(say({ type: "rename" }), "edits[1]: Es fehlt, was sich ändern soll: name, goal.");
  assertEquals(say(known), "edits[1]: Es fehlt, was sich ändern soll: title, minutes, kind, routine_id.");
  for (
    const edit of [
      { type: "rename", name: "Juli" },
      { type: "rename", goal: "Locker laufen" },
      { ...known, title: "Lauf" },
      { ...known, minutes: 40 },
      { ...known, kind: "running" },
      { ...known, routine_id: null },
    ]
  ) assertEquals(say(edit), null, JSON.stringify(edit));
});

Deno.test("Namen: Emojis und fremde Schriften bleiben heil, Verstecktes und Leeres nicht", () => {
  for (
    const name of [
      "Käse & Brot",
      "❤️ Lauf",
      "❤️‍🔥",
      "👨‍👩‍👧",
      "🏌🏽‍♂️",
      "🇩🇪",
      "1️⃣ Tag",
      "क्‍ष",
      "寿司",
      "👍",
    ]
  ) assertEquals(problem({ name }), null, JSON.stringify(name));
  const hidden = [
    "a\u{E0100}b",
    "a\uFE0Fb",
    "1\uFE0F",
    "❤\uFE0F\uFE0F",
    "❤\uFE01",
    "a\u200Bb",
    "a\nb",
    "\uD83D",
  ];
  for (const name of hidden) {
    assertStringIncludes(
      problem({ items: [{ name }] }) ?? "",
      "items[0].name: Zeilenumbrüche",
      JSON.stringify(name),
    );
  }
  for (const name of ["\u200D", "\u3164", "\u2800", " \u00A0", "\u0301", "\u115F\u200D"]) {
    assertStringIncludes(problem({ name }) ?? "", "sichtbares Zeichen", JSON.stringify(name));
  }
});

Deno.test("Fehler: Jeder ungültige Aufruf des Vertrags nennt einen Grund, kein Wert kommt zurück", () => {
  for (const { name, input, valid } of calls) {
    assertEquals(mismatch(input, schemaOf(name)) === null, valid, `${name} ${JSON.stringify(input)}`);
  }
  const say = (name: string, input: unknown) => mismatch(input, schemaOf(name));
  const move = { type: "move", unit_id: "0a1b2c3d", revision: "0a1b2c3d", week: 2, weekday: 1 };
  const edits = (edit: Json) => ({ plan_id: "0a1b2c3d", edits: [move, edit] });
  assertEquals(
    say("change_plan", edits({ ...move, week: 17 })),
    "edits[1].week: erwartet ganze Zahl 1 bis 16",
  );
  assertStringIncludes(
    say("change_plan", edits({ type: "GEHEIM" }))!,
    "edits[1].type: erwartet eines von move, ",
  );
  assertStringIncludes(say("log_drink", { kind: "water" })!, "amount: fehlt, erwartet Zahl 1 bis 3000");
  assertStringIncludes(
    say("set_journal_entry", { tag_id: "mood", date: "2026-06-17", value: "GEHEIM" })!,
    " oder null",
  );
  assertStringIncludes(say("log_drink", "GEHEIM")!, "erwartet Objekt");
  for (
    const wrong of [{ kind: "water", amount: 1, GEHEIM: 1 }, { kind: "GEHEIM", amount: 1 }, {
      kind: "water",
      amount: "GEHEIM",
    }]
  ) {
    assertFalse(say("log_drink", wrong)!.includes("GEHEIM"));
  }
});
