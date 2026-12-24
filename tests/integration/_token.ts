// Selbst unterschriebene Token: mit dem Schlüssel des Stapels gültig bis auf das, was ein Test verändert.
import { importJWK, type JWK, type JWTPayload, SignJWT } from "jose";
import { API } from "./_hilfe.ts";

function ownKey(): JWK {
  const keys = Deno.readTextFileSync(new URL("../../supabase/signing_keys.json", import.meta.url));
  // Ohne key_ops: Dort steht auch "verify", das ein privater Schlüssel beim Einlesen nicht haben darf.
  const { key_ops: _, ...jwk } = JSON.parse(keys)[0];
  return jwk;
}

export async function sign(claims: JWTPayload, { expires = "5m", key = ownKey() } = {}): Promise<string> {
  const { iss = `${API}/auth/v1`, aud = "authenticated", iat, ...rest } = claims;
  return await new SignJWT({ role: "authenticated", ...rest })
    .setProtectedHeader({ alg: "ES256", kid: ownKey().kid! })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt(iat)
    .setExpirationTime(expires)
    .sign(await importJWK(key, "ES256"));
}

export async function foreignKey(): Promise<JWK> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const { key_ops: _, ...jwk } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return jwk as JWK;
}
