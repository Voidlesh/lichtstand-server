// Bestehende Verbindungen. Alles hier geht immer, auch gesperrt oder mit ausgeschaltetem Zugang, und wirkt beim
// nächsten Aufruf der KI.
import type { AppCaller } from "../_shared/auth.ts";
import { fields, readJson } from "../_shared/body.ts";
import { unwrap } from "../_shared/db.ts";
import { ApiError } from "../_shared/http.ts";
import { describe } from "./describe.ts";
import { checkRights } from "./rights.ts";

export async function listConnections(_req: Request, { admin, userId }: AppCaller): Promise<Response> {
  const result = await admin.from("connections")
    .select("id, client_id, name, redirect_uri, areas, write_areas, created_at, last_used")
    .eq("user_id", userId).is("revoked_at", null).order("created_at");
  const connections = unwrap(result).map(({ name, redirect_uri, ...rest }) => ({
    ...rest,
    ...describe(name, redirect_uri),
  }));
  return Response.json({ connections });
}

export async function changeRights(
  req: Request,
  { admin, userId }: AppCaller,
  id: string,
): Promise<Response> {
  const body = fields(await readJson(req, 10_000, "invalid_request"), ["areas", "write_areas"]);
  const { areas, write_areas } = checkRights(body.areas, body.write_areas);
  const rights = { p_user: userId, p_id: id, p_areas: areas, p_write_areas: write_areas };
  if (!unwrap(await admin.rpc("change_connection", rights))) throw new ApiError("not_found");
  return new Response(null, { status: 204 });
}

/** Zweimal Trennen ist kein Fehler. Danach widerruft die App noch die Zustimmung bei Supabase Auth. */
export async function disconnect(_req: Request, { admin, userId }: AppCaller, id: string): Promise<Response> {
  const nothing = { p_user: userId, p_id: id, p_areas: null, p_write_areas: null };
  unwrap(await admin.rpc("change_connection", nothing));
  return new Response(null, { status: 204 });
}
