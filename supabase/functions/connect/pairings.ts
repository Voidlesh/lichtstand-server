// Die Schritte auf dem iPhone. Wer zuerst kommt und was ein Zustand erlaubt, entscheidet nur SQL
// (0005_verbindungen.sql).
import type { AppCaller } from "../_shared/auth.ts";
import { inBackground } from "../_shared/background.ts";
import { fields, readJson, reject, text } from "../_shared/body.ts";
import { hashCode, newCode } from "../_shared/code.ts";
import { seal } from "../_shared/crypto.ts";
import { type Admin, unwrap } from "../_shared/db.ts";
import { ApiError, isErrorCode } from "../_shared/http.ts";
import { log } from "../_shared/log.ts";
import { belongsTo } from "../_shared/redirects.ts";
import { describe } from "./describe.ts";
import { checkRights } from "./rights.ts";

const MAX_BYTES = 10_000;
/** Seit Konten ohne Code entstehen, braucht auch das eine Grenze. Getrennte zählen nicht. */
const MAX_CONNECTIONS = 20;

/** Ablehnen und Zustand gehen auch gesperrt und mit ausgeschaltetem Zugang, alles andere nicht. */
function requireOn({ account }: AppCaller): void {
  if (account.blocked) throw new ApiError("blocked");
  if (!account.features.mcp_read) throw new ApiError("mcp_off");
}

export async function start(_req: Request, caller: AppCaller): Promise<Response> {
  requireOn(caller);
  const { admin, userId } = caller;
  const { count, error } = await admin.from("connections").select("id", { count: "exact", head: true })
    .eq("user_id", userId).is("revoked_at", null);
  if (error) throw new ApiError("internal");
  if ((count ?? 0) >= MAX_CONNECTIONS) throw new ApiError("too_many_connections");
  const code = newCode(8);
  const expires_at = unwrap(
    await admin.rpc("start_pairing", { p_user: userId, p_code_hash: await hashCode(code) }),
  );
  inBackground(deleteUnusedClients(admin));
  return Response.json({ code, expires_at });
}

async function pairingOf({ admin, userId }: AppCaller) {
  const result = await admin.from("pairings")
    .select("id, state, expires_at, client_name, redirect_uri, reason").eq("user_id", userId).maybeSingle();
  return unwrap(result);
}

/** Die Zahl und die Kennung des Vorgangs fehlen hier mit Absicht: Die Zahl muss der Mensch von der Seite holen. */
export async function current(_req: Request, caller: AppCaller): Promise<Response> {
  const pairing = await pairingOf(caller);
  if (!pairing) return Response.json({ state: "expired" });
  const { state, expires_at, client_name, redirect_uri, reason } = pairing;
  const isWaiting = state === "open" || state === "claimed" || state === "confirmed";
  return Response.json({
    state: isWaiting && Date.parse(expires_at) <= Date.now() ? "expired" : state,
    ...redirect_uri !== null && describe(client_name, redirect_uri),
    ...reason !== null && { reason },
  });
}

export async function confirm(req: Request, caller: AppCaller): Promise<Response> {
  requireOn(caller);
  const { number } = fields(await readJson(req, MAX_BYTES, "invalid_request"), ["number"]);
  // Ein Vertipper ohne zwei Ziffern kostet den einen Versuch nicht.
  if (!Number.isInteger(number) || (number as number) < 10 || (number as number) > 99) reject();
  const result = unwrap(
    await caller.admin.rpc("confirm_pairing", { p_user: caller.userId, p_number: number as number }),
  );
  if ("authorization_id" in result) return Response.json(result);
  throw new ApiError(isErrorCode(result.code) ? result.code : "internal");
}

export async function approve(req: Request, caller: AppCaller): Promise<Response> {
  requireOn(caller);
  const body = fields(await readJson(req, MAX_BYTES, "invalid_request"), [
    "areas",
    "write_areas",
    "redirect_url",
  ]);
  const { areas, write_areas } = checkRights(body.areas, body.write_areas);
  const target = text(body.redirect_url);
  const pairing = await pairingOf(caller);
  if (pairing?.state !== "confirmed") throw new ApiError("not_ready");
  if (!belongsTo(target, pairing.redirect_uri!)) reject();
  const done = unwrap(
    await caller.admin.rpc("approve_pairing", {
      p_pairing: pairing.id,
      p_areas: areas,
      p_write_areas: write_areas,
      p_redirect: await seal(caller.userId, `pairing:${pairing.id}`, target),
    }),
  );
  if (!done) throw new ApiError("request_expired");
  return new Response(null, { status: 204 });
}

/** Steht die Verbindung schon, ändert Ablehnen nichts mehr. Dafür gibt es Trennen. */
export async function deny(_req: Request, { admin, userId }: AppCaller): Promise<Response> {
  const { error } = await admin.from("pairings").update({ state: "denied", reason: "denied" })
    .eq("user_id", userId).in("state", ["open", "claimed", "confirmed"]);
  if (error) throw new ApiError("internal");
  return new Response(null, { status: 204 });
}

/** Jede KI meldet sich selbst als Programm an, auch wenn daraus nie eine Verbindung wird. */
async function deleteUnusedClients(admin: Admin): Promise<void> {
  try {
    for (const client of unwrap(await admin.rpc("unused_clients", {}))) {
      const { error } = await admin.auth.admin.oauth.deleteClient(client);
      if (error) throw new ApiError("internal");
    }
  } catch {
    log("clients_not_deleted");
  }
}
