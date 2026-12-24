// GET /account zeigt Umfang und Verbrauch, DELETE /account löscht das Konto.
import { sharingNumbers } from "../_shared/areas.ts";
import { requireApp } from "../_shared/auth.ts";
import { inBackground } from "../_shared/background.ts";
import type { Admin } from "../_shared/db.ts";
import { ApiError } from "../_shared/http.ts";
import { deleteProfiles, ensureProfile } from "../_shared/profile.ts";

export async function account(req: Request): Promise<Response> {
  if (!/^\/account\/?$/.test(new URL(req.url).pathname)) throw new ApiError("not_found");
  if (req.method !== "GET" && req.method !== "DELETE") throw new ApiError("method_not_allowed");

  const { userId, account, admin } = await requireApp(req);
  if (req.method === "DELETE") {
    await deleteAccount(admin, userId);
    return new Response(null, { status: 204 });
  }
  if (account.blocked) throw new ApiError("blocked");
  await touch(admin, userId);
  inBackground(ensureProfile(admin, userId));
  inBackground(deleteProfiles(admin));
  const { features, models, quota, photos_left } = account;
  const sharing = await sharingNumbers(admin, userId);
  return Response.json({ features, models, quota, photos_left, sharing });
}

/** Alles Weitere hängt mit `on delete cascade` an auth.users, Kostenzeilen verlieren nur den Bezug. */
async function deleteAccount(admin: Admin, userId: string): Promise<void> {
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error && error.status !== 404) throw new ApiError("internal");
  // Ein Trigger hat das Profil bei Anthropic vorgemerkt.
  inBackground(deleteProfiles(admin));
}

/** Höchstens ein Schreiben am Tag. Der Nachtlauf löscht Konten nach 180 Tagen ohne Kontakt. */
async function touch(admin: Admin, userId: string): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const { error } = await admin.from("accounts").update({ last_seen: today })
    .eq("user_id", userId).lt("last_seen", today);
  if (error) throw new ApiError("internal");
}
