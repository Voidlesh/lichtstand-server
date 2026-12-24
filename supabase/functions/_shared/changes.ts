// Änderungen einer verbundenen KI: annehmen, bereithalten, Stand melden. Welcher Zustand auf welchen folgt, entscheidet
// nur SQL (0007_aenderungen.sql). Freien Text gibt es hier nur in den verschlüsselten Argumenten.
import type { Json } from "./body.ts";
import { fingerprint, open, seal } from "./crypto.ts";
import { type AddedChange, type Admin, unwrap } from "./db.ts";
import { ApiError } from "./http.ts";
import { log } from "./log.ts";

/** Was das iPhone melden kann und mit welchen Gründen. Feste Kennungen, damit keine Werte mitkommen. */
export const REPORTS: Record<string, readonly string[]> = {
  applied: ["overlap"],
  needs_confirmation: ["conflict"],
  rejected: [
    "unknown",
    "invalid",
    "not_shared",
    "not_found",
    "conflict",
    "too_old",
    "internal",
    "not_allowed",
    "expired",
    "declined",
  ],
  undone: [],
};

/** Diese setzen einen Wert, die übrigen fügen etwas hinzu. */
const replaces = (action: string, args: Json) =>
  ["set_journal_entry", "set_plan_status", "change_plan"].includes(action) ||
  (action === "save_routine" && args.id !== undefined);

const placeOf = (id: string) => `change:${id}`;

/** Gleicher Text für gleiche Angaben, egal in welcher Reihenfolge die Felder stehen. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1);
  return `{${entries.map(([name, part]) => `${JSON.stringify(name)}:${canonical(part)}`).join()}}`;
}

/** Ohne Bruchteile: So liest auch der einfache Datumsleser von Swift die Uhrzeit. */
export const wholeSeconds = (time: string): string => `${new Date(time).toISOString().slice(0, 19)}Z`;

interface Origin {
  admin: Admin;
  userId: string;
  connection: { id: string; rights_number: number };
}

export async function addChange(
  { admin, userId, connection }: Origin,
  action: string,
  area: string,
  args: Json,
): Promise<AddedChange> {
  const id = crypto.randomUUID();
  return unwrap(
    await admin.rpc("add_change", {
      p_connection: connection.id,
      p_rights: connection.rights_number,
      p_id: id,
      p_action: action,
      p_area: area,
      p_args: await seal(userId, placeOf(id), JSON.stringify(args)),
      p_fingerprint: await fingerprint(userId, `${action}|${canonical(args)}`),
      p_undo: null,
      p_replaces: replaces(action, args),
    }),
  );
}

/** `target`: Kennung der eigenen Änderung, auch nur ihre ersten 8 Zeichen. */
export async function addUndo(
  { admin, connection }: Origin,
  action: string,
  target: string,
): Promise<AddedChange> {
  return unwrap(
    await admin.rpc("add_change", {
      p_connection: connection.id,
      p_rights: connection.rights_number,
      p_id: crypto.randomUUID(),
      p_action: action,
      p_area: null,
      p_args: null,
      p_fingerprint: null,
      p_undo: target,
      p_replaces: false,
    }),
  );
}

export interface WaitingChange {
  id: string;
  connection_id: string;
  action: string;
  args: Json;
  /** Stand der Werte, die diese KI zuletzt aus dem Bereich gelesen hat. Fehlt, wenn sie nichts gelesen hat. */
  base?: string;
  /** Fehlen Tag oder Uhrzeit in `args`, gilt dieser Zeitpunkt, nicht der des Abholens. */
  created_at: string;
}

/** Unlesbares (anderer DATA_KEY) gilt als gescheitert. Sonst stünde es 7 Tage vorn und hielte die übrigen auf. */
export async function waitingChanges(admin: Admin, userId: string): Promise<WaitingChange[]> {
  while (true) {
    const rows = unwrap(await admin.rpc("waiting_changes", { p_user: userId }));
    const changes: WaitingChange[] = [];
    for (const { args, target, base, ...change } of rows) {
      const readable = target ? { change_id: target } : await openArgs(userId, change.id, args!);
      if (readable) {
        changes.push({
          ...change,
          created_at: wholeSeconds(change.created_at),
          args: readable,
          ...base !== null && { base },
        });
        continue;
      }
      log("change_unreadable");
      const failed = { p_user: userId, p_id: change.id, p_state: "rejected", p_reason: "internal" };
      unwrap(await admin.rpc("report_change", failed));
    }
    // War alles unlesbar, warten dahinter vielleicht noch andere. Leer heißt für die App: fertig.
    if (changes.length > 0 || rows.length === 0) return changes;
  }
}

async function openArgs(userId: string, id: string, stored: string): Promise<Json | null> {
  try {
    return JSON.parse(await open(userId, placeOf(id), stored));
  } catch (caught) {
    // Fehlt der Schlüssel ganz, ist der Server falsch eingerichtet und nicht die Änderung kaputt.
    if (caught instanceof ApiError) throw caught;
    return null;
  }
}
