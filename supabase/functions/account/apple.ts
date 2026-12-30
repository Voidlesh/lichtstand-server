// Widerruft beim Löschen die Anmeldung mit Apple. Dafür speichert der Server nichts: Die App schickt einen frischen
// Autorisierungscode, der einmal und 5 Minuten gilt. Apple tauscht ihn gegen ein Token, das hier gleich widerrufen wird.
// Quelle: developer.apple.com/documentation/signinwithapplerestapi, 30.12.2026.
import { decodeJwt, SignJWT } from "jose";
import { fromBase64 } from "../_shared/bytes.ts";
import { log } from "../_shared/log.ts";

/** Für beide Aufrufe zusammen, so lange wartet die App. */
const TIMEOUT_MS = 10_000;
const APPLE = "https://appleid.apple.com";

interface AppleClient {
  id: string;
  secret: string;
}

/** Null, solange der Betreiber keinen Schlüssel hinterlegt hat. */
async function appleClient(): Promise<AppleClient | null> {
  const [id, team, keyId, pem] = ["CLIENT_ID", "TEAM_ID", "KEY_ID", "PRIVATE_KEY"]
    .map((name) => Deno.env.get(`APPLE_${name}`));
  if (!id || !team || !keyId || !pem) return null;
  // Der Inhalt der .p8-Datei, mit oder ohne Kopfzeilen und Umbrüche.
  const bytes = fromBase64(pem.replace(/-----[^-]+-----|\\n|\s/g, ""));
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("pkcs8", bytes, curve, false, ["sign"]);
  const secret = await new SignJWT().setProtectedHeader({ alg: "ES256", kid: keyId })
    .setIssuer(team).setSubject(id).setAudience(APPLE).setIssuedAt().setExpirationTime("5m").sign(key);
  return { id, secret };
}

async function revoke(client: AppleClient, code: string, appleIds: string[]): Promise<boolean> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const post = (path: string, more: Record<string, string>) =>
    fetch(`${Deno.env.get("APPLE_BASE_URL") ?? APPLE}${path}`, {
      method: "POST",
      body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...more }),
      signal,
    });

  const exchanged = await post("/auth/token", { grant_type: "authorization_code", code });
  if (!exchanged.ok) return false;
  const { id_token, refresh_token } = await exchanged.json();
  // Kommt gerade direkt von Apple, deshalb ohne Prüfung der Unterschrift. Der Code eines anderen Apple-Kontos
  // widerruft nichts, sonst hieße es fälschlich „erledigt“.
  if (appleIds.length !== 1 || decodeJwt(id_token).sub !== appleIds[0]) return false;
  // Auf ein unbekanntes Token antwortet Apple beim Widerruf auch mit 200, „undefined“ gälte sonst als erledigt.
  if (typeof refresh_token !== "string" || refresh_token === "") return false;
  const revoked = await post("/auth/revoke", { token: refresh_token, token_type_hint: "refresh_token" });
  return revoked.status === 200;
}

/** Wahr nur, wenn Apple es bestätigt hat. Wirft nie: Das Konto ist zu diesem Zeitpunkt schon gelöscht. */
export async function revokeApple(code: string | null, appleIds: string[]): Promise<boolean> {
  try {
    const client = await appleClient();
    if (client && code !== null && await revoke(client, code, appleIds)) return true;
  } catch { /* wie abgelehnt */ }
  log("apple_not_revoked");
  return false;
}
