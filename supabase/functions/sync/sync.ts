// Übertragung der freigegebenen Bereiche. Löschen geht immer, auch gesperrt oder mit ausgeschaltetem Abgleich.
//   PUT    /sync/areas/<Bereich>   ersetzt den ganzen Bereich
//   DELETE /sync/areas/<Bereich>   Freigabe beendet
//   DELETE /sync                   Übertragung beendet: alles löschen, alle Verbindungen trennen
//   GET    /sync/changes           was die eigene KI ändern möchte
//   POST   /sync/changes/<Kennung> was daraus auf dem iPhone wurde
import { areaSchema, isArea, isAreaData, MAX_AREA_BYTES, saveArea } from "../_shared/areas.ts";
import { type AppCaller, requireApp } from "../_shared/auth.ts";
import { fields, readJson, reject } from "../_shared/body.ts";
import { unwrap } from "../_shared/db.ts";
import { ApiError } from "../_shared/http.ts";
import { listChanges, reportChange } from "./changes.ts";

/** Platz für `schema`, `as_of` und `sharing` um den Bereich herum. */
const ENVELOPE_BYTES = 200;
/** Mehr fasst `int` in Postgres nicht. */
const MAX_INT = 2 ** 31 - 1;

export async function sync(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/$/, "");
  if (path === "/sync/changes") {
    if (req.method !== "GET") throw new ApiError("method_not_allowed");
    return listChanges(await requireApp(req));
  }
  // Swift schreibt Kennungen groß.
  const change = /^\/sync\/changes\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(path)?.[1];
  if (change) {
    if (req.method !== "POST") throw new ApiError("method_not_allowed");
    return reportChange(req, await requireApp(req), change);
  }
  const [, , areas, area, ...rest] = path.split("/");
  if (rest.length > 0 || (areas !== undefined && (areas !== "areas" || !isArea(area)))) {
    throw new ApiError("not_found");
  }
  if (req.method !== "DELETE" && (req.method !== "PUT" || !area)) throw new ApiError("method_not_allowed");

  const caller = await requireApp(req);
  if (req.method === "PUT") await replaceArea(req, caller, area!);
  else unwrap(await caller.admin.rpc("stop_sharing", { p_user: caller.userId, p_area: area }));
  return new Response(null, { status: 204 });
}

async function replaceArea(req: Request, { userId, account, admin }: AppCaller, area: string): Promise<void> {
  if (account.blocked) throw new ApiError("blocked");
  if (!account.features.sync) throw new ApiError("sync_off");
  const body = await readJson(req, MAX_AREA_BYTES + ENVELOPE_BYTES, "area_too_large");
  const { schema, as_of, sharing, data } = fields(body, ["schema", "as_of", "sharing", "data"]);
  if (!Number.isInteger(sharing) || (sharing as number) < 1 || (sharing as number) > MAX_INT) reject();
  if (!Number.isInteger(schema) || typeof as_of !== "string") reject();
  if (!isAreaData(data, areaSchema(area, schema as number))) reject();
  // Uhrzeit mit Zeitzone. Ohne sie wüsste die KI nicht, wie alt die Werte sind.
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(as_of) ||
    Number.isNaN(Date.parse(as_of))
  ) {
    reject();
  }
  if (data.schema !== schema || data.as_of !== as_of) reject();
  await saveArea(admin, userId, area, data, sharing as number);
}
