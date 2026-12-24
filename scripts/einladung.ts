// deno run -EN scripts/einladung.ts <Stufe> [Nutzungen, sonst 1] [Tage, sonst 14]
// Gibt den Code einmal aus. Gespeichert wird nur der Hash.
import { hashCode, newCode } from "../supabase/functions/_shared/code.ts";
import { adminFromEnv, fail, print } from "./_werkzeug.ts";

const [tier, uses = "1", days = "14"] = Deno.args;
const positive = /^[1-9][0-9]{0,3}$/;
if (!tier || !positive.test(uses) || !positive.test(days)) {
  fail("Aufruf: einladung.ts <Stufe> [Nutzungen] [Tage], Zahlen von 1 bis 9999");
}

const code = newCode();
const { error } = await adminFromEnv().from("invites").insert({
  code_hash: await hashCode(code),
  tier,
  uses_left: Number(uses),
  expires_at: new Date(Date.now() + Number(days) * 86_400_000).toISOString(),
});
if (error) {
  fail(error.code === "23503" ? `Die Stufe „${tier}“ gibt es nicht.` : `Nicht gespeichert (${error.code}).`);
}
print(code);
