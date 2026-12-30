// GET /account zeigt Umfang und Verbrauch, POST /account/invite löst einen Einladungscode ein, DELETE /account löscht
// das Konto und widerruft die Anmeldung mit Apple.
import { sharingNumbers } from "../_shared/areas.ts";
import { type AppCaller, requireApp } from "../_shared/auth.ts";
import { inBackground } from "../_shared/background.ts";
import { fields, readJson, readOptionalJson, reject, text } from "../_shared/body.ts";
import { hashCode } from "../_shared/code.ts";
import { type Admin, unwrap } from "../_shared/db.ts";
import { ApiError, isErrorCode } from "../_shared/http.ts";
import { deleteProfiles, ensureProfile } from "../_shared/profile.ts";
import { accountState } from "../_shared/quota.ts";
import { revokeApple } from "./apple.ts";

const MAX_BYTES = 10_000;

type Route = (req: Request, caller: AppCaller) => Promise<Response>;

const ROUTES: Record<string, Record<string, Route>> = {
  "/account": { GET: show, DELETE: remove },
  "/account/invite": { POST: redeem },
};

export async function account(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/$/, "");
  const methods = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  if (!methods) throw new ApiError("not_found");
  const route = Object.hasOwn(methods, req.method) ? methods[req.method] : undefined;
  if (!route) throw new ApiError("method_not_allowed");
  return route(req, await requireApp(req));
}

async function show(_req: Request, { userId, account, admin }: AppCaller): Promise<Response> {
  if (account.blocked) throw new ApiError("blocked");
  await touch(admin, userId);
  // Ohne KI erfährt Anthropic auch nicht, dass es dieses Konto gibt.
  if (!account.needs_invite) inBackground(ensureProfile(admin, userId));
  inBackground(deleteProfiles(admin));
  const { features, models, quota, photos_left, needs_invite, apple } = account;
  const sharing = await sharingNumbers(admin, userId);
  return Response.json({ features, models, quota, photos_left, needs_invite, apple, sharing });
}

/** Antwortet wie GET mit dem neuen Umfang. Was zählt und wie oft, entscheidet nur SQL (0010_apple_konten.sql). */
async function redeem(req: Request, caller: AppCaller): Promise<Response> {
  const body = fields(await readJson(req, MAX_BYTES, "invalid_request"), ["code"]);
  const { admin, userId } = caller;
  const result = unwrap(
    await admin.rpc("redeem_invite", { p_user: userId, p_code_hash: await hashCode(text(body.code)) }),
  );
  if (!result.ok) {
    const details = result.resets_at ? { resets_at: result.resets_at } : {};
    throw new ApiError(isErrorCode(result.code) ? result.code : "internal", details);
  }
  const account = await accountState(admin, userId);
  if (!account) throw new ApiError("unauthorized");
  return show(req, { ...caller, account });
}

/**
 * Alles Weitere hängt mit `on delete cascade` an auth.users, Kostenzeilen verlieren nur den Bezug. Gelöscht wird
 * zuerst und immer. Ob Apple die Anmeldung danach widerrufen hat, sagt die Antwort.
 */
async function remove(req: Request, { admin, userId }: AppCaller): Promise<Response> {
  const code = authorizationCode(await readOptionalJson(req, MAX_BYTES, "invalid_request"));
  const appleIds = unwrap(await admin.rpc("apple_ids", { p_user: userId }));
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error && error.status !== 404) throw new ApiError("internal");
  // Ein Trigger hat das Profil bei Anthropic vorgemerkt.
  inBackground(deleteProfiles(admin));
  if (appleIds.length === 0) return new Response(null, { status: 204 });
  return Response.json({ apple_revoked: await revokeApple(code, appleIds) });
}

function authorizationCode(body: unknown): string | null {
  if (body === null) return null;
  const code = text(fields(body, ["authorization_code"]).authorization_code);
  return code.length > 0 && code.length <= 2000 ? code : reject();
}

/** Höchstens ein Schreiben am Tag. Der Nachtlauf löscht Konten nach 180 Tagen ohne Kontakt. */
async function touch(admin: Admin, userId: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const { error } = await admin.from("accounts").update({ last_seen: today })
    .eq("user_id", userId).lt("last_seen", today);
  if (error) throw new ApiError("internal");
}
