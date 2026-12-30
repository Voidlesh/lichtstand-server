// deno run -EN scripts/schalter.ts                  zeigt alle Schalter
// deno run -EN scripts/schalter.ts <Name> <Wert>    setzt einen, wirkt bei der nächsten Anfrage
import { adminFromEnv, fail, print } from "./_werkzeug.ts";

const onOff = /^(on|off)$/;
const amount = /^[0-9]{1,15}$/;
const allowed: Record<string, RegExp> = {
  ai: onOff,
  sync: onOff,
  mcp: onOff,
  research: onOff,
  // Steht als `aud` in jedem Token einer KI. Ohne sie bekommt keine eines.
  mcp_url: /^https?:\/\/[a-z0-9.:-]+\/functions\/v1\/mcp$/,
  monthly_cap_microusd: amount,
  daily_cap_microusd: amount,
  // Konten ohne Einladungscode (Apple) je Tag, 0 heißt keine neuen.
  daily_new_accounts: amount,
};

const [key, value] = Deno.args;
if (key !== undefined && !(value !== undefined && Object.hasOwn(allowed, key) && allowed[key]!.test(value))) {
  fail(
    `Erlaubt: ${
      Object.keys(allowed).join(", ")
    }. Wert: on oder off, bei Grenzen eine ganze Zahl (bei _microusd Mikrodollar), ` +
      "bei mcp_url <Projekt>/functions/v1/mcp.",
  );
}

const admin = adminFromEnv();
if (key !== undefined) {
  const { error } = await admin.from("switches").upsert({ key, value });
  if (error) fail(`Nicht gespeichert (${error.code}).`);
}
const { data, error } = await admin.from("switches").select("key, value").order("key");
if (error) fail(`Nicht lesbar (${error.code}).`);
for (const row of data) print(`${row.key} = ${row.value}`);
