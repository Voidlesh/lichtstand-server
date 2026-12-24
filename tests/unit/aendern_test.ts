// Änderungen der eigenen KI ohne Stapel: Angaben gegen den Vertrag, Werkzeuge je Recht, Texte zu jedem Zustand.
import { assert, assertEquals, assertFalse } from "@std/assert";
import type { AreaData, StoredArea } from "../../supabase/functions/_shared/areas.ts";
import type { Json } from "../../supabase/functions/_shared/body.ts";
import { newestContract } from "../../supabase/functions/_shared/catalog.ts";
import { canonical, REPORTS } from "../../supabase/functions/_shared/changes.ts";
import { fits, type Schema } from "../../supabase/functions/_shared/schema.ts";
import { isAllowedResult } from "../../supabase/functions/ai/results.ts";
import { REASONS } from "../../supabase/functions/mcp/changes.ts";
import { read } from "../../supabase/functions/mcp/filter.ts";
import { toolsFor } from "../../supabase/functions/mcp/mcp.ts";
import { AREAS } from "../../vertrag/bereiche.ts";

const contract = newestContract();
const ALL = Object.keys(AREAS[1].areas);
const { calls } = JSON.parse(
  Deno.readTextFileSync(new URL("../../vertrag/1/beispiele/aufrufe.json", import.meta.url)),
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
    isAllowedResult(JSON.stringify({ ...result, ...change }), "log_workout", contract);
  assert(allowed({ hint: "Zu dieser Zeit gab es schon ein Training." }));
  assertFalse(allowed({ hints: "x" }));
});

Deno.test("Biologisches Alter: ohne Journal nur bekannte Einflüsse, die nicht daraus stammen", () => {
  const data = JSON.parse(
    Deno.readTextFileSync(new URL("../../vertrag/1/beispiele/bereich-body.json", import.meta.url)),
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
