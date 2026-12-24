// deno run -EN scripts/konto-loeschen.ts              zeigt alle Konten
// deno run -EN scripts/konto-loeschen.ts <Kennung>    löscht eines samt allen Daten, ohne Rückweg
import { adminFromEnv, fail, print } from "./_werkzeug.ts";

const admin = adminFromEnv();
const [userId] = Deno.args;

if (userId === undefined) {
  const { data, error } = await admin.from("accounts").select("user_id, tier, created_at, last_seen")
    .order("last_seen");
  if (error) fail(`Nicht lesbar (${error.code}).`);
  for (const row of data) {
    print(`${row.user_id}  ${row.tier}  angelegt ${row.created_at.slice(0, 10)}  zuletzt ${row.last_seen}`);
  }
} else {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId)) {
    fail("Das ist keine Kennung eines Kontos.");
  }
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) fail(error.status === 404 ? "Dieses Konto gibt es nicht." : `Nicht gelöscht (${error.status}).`);
  print("Gelöscht. Das Profil bei Anthropic folgt, sobald die nächste App den Server fragt.");
}
