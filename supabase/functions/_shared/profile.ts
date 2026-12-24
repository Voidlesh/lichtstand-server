// Je Konto ein Profil bei Anthropic, damit eine Sperre nur dieses Konto trifft. Ohne persönliche Angaben.
import { anthropicClient, isNotFound } from "./anthropic.ts";
import { type Admin, unwrap } from "./db.ts";
import { ApiError } from "./http.ts";
import { log } from "./log.ts";

export interface Attribution {
  profile: string | null;
  /** Geht als `metadata.user_id` mit. So trifft eine Sperre auch ohne Profil nicht gleich alle Konten. */
  pseudonym: string;
}

export async function attributionOf(admin: Admin, userId: string): Promise<Attribution> {
  const result = await admin.from("accounts").select("anthropic_profile, anthropic_pseudonym")
    .eq("user_id", userId).maybeSingle();
  const row = unwrap(result);
  if (!row) throw new ApiError("unauthorized");
  return { profile: row.anthropic_profile, pseudonym: row.anthropic_pseudonym };
}

/** Scheitert das Anlegen, geht es ohne Profil weiter. Der nächste `GET /account` versucht es wieder. */
export async function ensureProfile(admin: Admin, userId: string): Promise<void> {
  try {
    if ((await attributionOf(admin, userId)).profile) return;
    const { id } = await anthropicClient().userProfiles.create({}, { timeout: 10_000 });
    const kept = unwrap(
      await admin.from("accounts").update({ anthropic_profile: id })
        .eq("user_id", userId).is("anthropic_profile", null).select("user_id"),
    );
    // Konto inzwischen gelöscht, oder ein zweiter Aufruf war schneller.
    if (kept.length === 0) unwrap(await admin.from("deleted_profiles").insert({ profile: id }));
  } catch {
    log("profile_missing", { user: userId });
  }
}

/**
 * Nach einem Schlüssel aus einer anderen Organisation kennt Anthropic die Kennung nicht mehr. Dann wird sie
 * gelöscht, der nächste `GET /account` legt eine neue an. Gibt es das Profil noch, ist es vielleicht gesperrt:
 * Ohne Kennung weiterzumachen würde die Sperre umgehen.
 */
export async function forgetUnknownProfile(
  admin: Admin,
  userId: string,
  profile: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await anthropicClient().userProfiles.retrieve(profile, {}, { timeout: 10_000, signal });
    return false;
  } catch (caught) {
    if (!isNotFound(caught)) return false;
  }
  log("profile_missing", { user: userId });
  unwrap(
    await admin.from("accounts").update({ anthropic_profile: null })
      .eq("user_id", userId).eq("anthropic_profile", profile),
  );
  return true;
}

/**
 * Löscht Profile, deren Konto weg ist. Läuft bei jedem Aufruf von `account` nebenher, deshalb braucht es dafür keinen
 * eigenen Dienst. Was scheitert, bleibt vorgemerkt. Anthropic behält Aufzeichnungen zur Sicherheit.
 */
export async function deleteProfiles(admin: Admin): Promise<void> {
  try {
    for (const profile of unwrap(await admin.rpc("profiles_to_delete", {}))) {
      try {
        await anthropicClient().userProfiles.delete(profile, {}, { timeout: 10_000 });
      } catch (caught) {
        if (!isNotFound(caught)) {
          log("profile_not_deleted");
          continue;
        }
      }
      unwrap(await admin.from("deleted_profiles").delete().eq("profile", profile));
    }
  } catch {
    log("profile_not_deleted");
  }
}
