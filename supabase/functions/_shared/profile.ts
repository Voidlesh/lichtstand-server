// Je Konto ein Profil bei Anthropic, damit eine Sperre nur dieses Konto trifft. Ohne persönliche Angaben.
import { anthropicClient } from "./anthropic.ts";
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
