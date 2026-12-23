// Je Konto ein Profil bei Anthropic, damit eine Sperre nur dieses Konto trifft. Ohne persönliche Angaben.
import { anthropicClient, isNotFound } from "./anthropic.ts";
import { type Admin, unwrap } from "./db.ts";
import { log } from "./log.ts";

export async function profileOf(admin: Admin, userId: string): Promise<string | null> {
  const result = await admin.from("accounts").select("anthropic_profile").eq("user_id", userId).maybeSingle();
  return unwrap(result)?.anthropic_profile ?? null;
}

/** Scheitert das Anlegen, geht es ohne Profil weiter. Der nächste `GET /account` versucht es wieder. */
export async function ensureProfile(admin: Admin, userId: string): Promise<void> {
  try {
    if (await profileOf(admin, userId)) return;
    const { id } = await anthropicClient().userProfiles.create({}, { timeout: 10_000 });
    unwrap(
      await admin.from("accounts").update({ anthropic_profile: id })
        .eq("user_id", userId).is("anthropic_profile", null),
    );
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
