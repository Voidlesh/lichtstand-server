// Schlüsselwechsel: Die Umgebung kennt nur den alten Schlüssel, die Adresse schon den neuen.
import { assertEquals, assertRejects } from "@std/assert";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { requireApp } from "../../supabase/functions/_shared/auth.ts";
import { ApiError } from "../../supabase/functions/_shared/http.ts";

const USER = "12345678-aaaa-4bbb-8ccc-000000000000";

async function newKey(kid: string) {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  return { kid, privateKey, jwk: { ...await exportJWK(publicKey), kid, alg: "ES256", use: "sig" } };
}

/** `host` je Test verschieden, weil die Bibliothek geladene Schlüssel je Adresse behält. */
async function call(
  host: string,
  key: Awaited<ReturnType<typeof newKey>>,
  environment: unknown[],
  published: unknown[] | null,
): Promise<string> {
  Deno.env.set("SUPABASE_URL", `http://${host}`);
  Deno.env.set("SUPABASE_JWKS", JSON.stringify({ keys: environment }));
  Deno.env.set("SUPABASE_SECRET_KEYS", '{"default":"nur-test"}');
  Deno.env.set("SUPABASE_PUBLISHABLE_KEYS", '{"default":"nur-test"}');
  const token = await new SignJWT({ sub: USER, role: "authenticated" })
    .setProtectedHeader({ alg: "ES256", kid: key.kid })
    .setIssuer(`http://${host}/auth/v1`).setAudience("authenticated")
    .setIssuedAt().setExpirationTime("5m").sign(key.privateKey);

  const original = globalThis.fetch;
  globalThis.fetch = (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/jwks.json")) return Promise.resolve(Response.json({ blocked: false }));
    return published
      ? Promise.resolve(Response.json({ keys: published }))
      : Promise.reject(new TypeError("aus"));
  };
  try {
    const headers = { authorization: `Bearer ${token}` };
    return (await requireApp(new Request("http://x/", { headers }))).userId;
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("Neuer Schlüssel gilt sofort, ein widerrufener nicht mehr, Ausfall ist kein 401", async () => {
  const [old, fresh] = [await newKey("alt"), await newKey("neu")];
  assertEquals(await call("neu.test", fresh, [old.jwk], [fresh.jwk]), USER);

  const revoked = await assertRejects(() => call("alt.test", old, [old.jwk], [fresh.jwk]), ApiError);
  assertEquals(revoked.code, "unauthorized");
  const outage = await assertRejects(() => call("aus.test", fresh, [fresh.jwk], null), ApiError);
  assertEquals(outage.code, "internal");
});
