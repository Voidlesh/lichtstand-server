// Die Bereiche, die das iPhone für die eigene KI überträgt. Jeder enthält schon, was dasselbe Werkzeug in der App
// zeigt.
import { AREAS } from "../../../vertrag/bereiche.ts";
import { hiddenTags, newestContract } from "./catalog.ts";
import { type Admin, unwrap } from "./db.ts";
import { open, seal } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { fits, type Schema } from "./schema.ts";

export interface AreaContract {
  schema: number;
  maximum_bytes: number;
  areas: Record<string, Schema>;
}

/**
 * Der Inhalt eines Bereichs, geprüft beim Hereinkommen. Die Teile stehen in `vertrag/<Nummer>/bereiche.json`. `guide`
 * fehlt hier: Hinweise für die KI schreibt der Server.
 */
export type AreaData = {
  as_of: string;
  today: string;
  overview: unknown;
} & Record<string, unknown>;

export interface StoredArea {
  data: AreaData;
  updated_at: string;
}

const held: Record<number, AreaContract> = AREAS;
const newest = held[Math.max(...Object.keys(held).map(Number))]!;

export const MAX_AREA_BYTES = newest.maximum_bytes;

export function isArea(name: unknown): name is string {
  return typeof name === "string" && Object.hasOwn(newest.areas, name);
}

/** Fassung `schema` der Bereiche. Kennt der Server nur neuere, muss die App aktualisiert werden. */
export function areaSchema(area: string, schema: number): Schema {
  const contracts = Object.values(held);
  const found = contracts.find((contract) => contract.schema === schema)?.areas[area];
  if (found) return found;
  const oldest = Math.min(...contracts.map((contract) => contract.schema));
  throw new ApiError(schema < oldest ? "app_outdated" : "invalid_request");
}

/** Genau die Form des Vertrags, sonst nichts. Beispieldaten sind keine Werte des Nutzers. */
export function isAreaData(value: unknown, schema: Schema): value is AreaData {
  return fits(value, schema, hiddenTags(newestContract(), "mcp")) &&
    (value as { is_demo?: boolean }).is_demo === false;
}

/** `started`: Beginn des Hochladens nach der Uhr der Datenbank. Endete seitdem eine Freigabe, wird nichts gespeichert. */
export async function saveArea(
  admin: Admin,
  userId: string,
  area: string,
  { guide: _, ...data }: AreaData,
  started: string,
): Promise<void> {
  const saved = unwrap(
    await admin.rpc("save_area", {
      p_user: userId,
      p_area: area,
      p_started: started,
      p_schema: data.schema as number,
      p_as_of: data.as_of as string,
      p_payload: await seal(userId, area, JSON.stringify(data)),
    }),
  );
  if (!saved) throw new ApiError("sharing_stopped");
}

export async function loadAreas(
  admin: Admin,
  userId: string,
  names: string[],
): Promise<Map<string, StoredArea>> {
  const result = await admin.from("areas").select("area, payload, updated_at").eq("user_id", userId).in(
    "area",
    names,
  );
  const found = new Map<string, StoredArea>();
  for (const { area, payload, updated_at } of unwrap(result)) {
    found.set(area, { data: JSON.parse(await open(userId, area, payload)), updated_at });
  }
  return found;
}
