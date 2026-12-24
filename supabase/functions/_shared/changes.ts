// Änderungen einer verbundenen KI: annehmen, bereithalten, Stand melden. Welcher Zustand auf welchen folgt, entscheidet
// nur SQL (0007_aenderungen.sql). Freien Text gibt es hier nur in den verschlüsselten Argumenten.
import type { Json } from "./body.ts";
import { fingerprint, open, seal } from "./crypto.ts";
import { type AddedChange, type Admin, unwrap } from "./db.ts";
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

export async function waitingChanges(admin: Admin, userId: string): Promise<WaitingChange[]> {
  const changes: WaitingChange[] = [];
  for (
    const { args, target, base, ...change } of unwrap(await admin.rpc("waiting_changes", { p_user: userId }))
  ) {
    try {
      changes.push({
        ...change,
        created_at: wholeSeconds(change.created_at),
        args: target ? { change_id: target } : JSON.parse(await open(userId, placeOf(change.id), args!)),
        ...base !== null && { base },
      });
    } catch {
      // Eine unlesbare Zeile (anderer DATA_KEY) hält die übrigen nicht auf.
      log("change_unreadable");
    }
  }
  return changes;
}
