// Änderungen der eigenen KI, von der Seite des iPhones: abholen, ausführen, melden.
import type { AppCaller } from "../_shared/auth.ts";
import { fields, readJson, reject } from "../_shared/body.ts";
import { REPORTS, waitingChanges } from "../_shared/changes.ts";
import { unwrap } from "../_shared/db.ts";
import { ApiError } from "../_shared/http.ts";

/** Kommt nach einer Pause mehrmals dieselbe, führt das iPhone sie trotzdem nur einmal aus: `id` ist eindeutig. */
export async function listChanges({ admin, userId, account }: AppCaller): Promise<Response> {
  if (account.blocked) throw new ApiError("blocked");
  if (!account.features.sync) throw new ApiError("sync_off");
  if (!account.features.mcp_write) throw new ApiError("mcp_off");
  return Response.json({ changes: await waitingChanges(admin, userId) });
}

/** Geht immer, auch gesperrt oder ausgeschaltet: Was schon ausgeführt ist, soll die KI auch erfahren. */
export async function reportChange(
  req: Request,
  { admin, userId }: AppCaller,
  id: string,
): Promise<Response> {
  const { state, reason } = fields(await readJson(req, 1_000, "invalid_request"), ["state"], ["reason"]);
  if (typeof state !== "string" || !Object.hasOwn(REPORTS, state)) reject();
  if (reason !== undefined && (typeof reason !== "string" || !REPORTS[state]!.includes(reason))) reject();
  const result = unwrap(
    await admin.rpc("report_change", {
      p_user: userId,
      p_id: id,
      p_state: state,
      p_reason: (reason as string | undefined) ?? null,
    }),
  );
  if (result === "not_found") throw new ApiError("not_found");
  if (result === "closed") throw new ApiError("change_closed");
  return new Response(null, { status: 204 });
}
