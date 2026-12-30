// Spielt Apple: Schlüssel und Anmeldetoken für Supabase Auth, Tausch und Widerruf für unsere Function.
// Grundlage: developer.apple.com/documentation/signinwithapplerestapi, Stand 30.12.2026.
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose";

export const APPLE = "https://appleid.apple.com";
/** Wie `client_id` in config.toml. */
export const BUNDLE_ID = "de.example.lichtstand";
export const TEAM_ID = "TEAM123456";
export const KEY_ID = "SCHLUESSEL";

interface TokenOptions {
  sub: string;
  nonce?: string;
  email?: string;
  aud?: string;
  expires?: string;
  /** Mit einem Schlüssel unterschreiben, den Apple nie veröffentlicht hat. */
  isForged?: boolean;
}

export interface Received {
  path: string;
  form: Record<string, string>;
}

const keys = await generateKeyPair("RS256", { extractable: true });
const forgedKeys = await generateKeyPair("RS256");
const kid = crypto.randomUUID();

export const newSub = () => `001234.${crypto.randomUUID().replaceAll("-", "")}.0912`;

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return digest.toHex();
}

/** Was das iPhone von Apple bekommt. `nonce` ist der rohe Wert, im Token steht sein SHA-256. */
export async function idToken(
  { sub, nonce, email, aud = BUNDLE_ID, expires = "10m", isForged = false }: TokenOptions,
): Promise<string> {
  return await new SignJWT({
    ...nonce !== undefined && { nonce: await sha256(nonce), nonce_supported: true },
    ...email !== undefined && { email, email_verified: true, is_private_email: true },
    auth_time: Math.floor(Date.now() / 1000),
  }).setProtectedHeader({ alg: "RS256", kid }).setIssuer(APPLE).setSubject(sub).setAudience(aud).setIssuedAt()
    .setExpirationTime(expires).sign(isForged ? forgedKeys.privateKey : keys.privateKey);
}

/** Öffentlicher Teil zu `APPLE_PRIVATE_KEY`, damit die Unterschrift der Function wirklich geprüft wird. */
async function publicKey(pkcs8: string) {
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.fromBase64(pkcs8), curve, true, ["sign"]);
  const { d: _, key_ops: __, ...jwk } = await crypto.subtle.exportKey("jwk", key);
  return await importJWK(jwk, "ES256");
}

export class FakeApple {
  readonly received: Received[] = [];
  readonly revoked: string[] = [];
  /** Statt einer Antwort: Status für diesen Pfad, oder es kommt nie eine. */
  broken: { path: string; status: number | "silent" } | null = null;
  /** Überschreibt Felder in der Antwort auf den Tausch, `undefined` lässt eines weg. */
  exchangeFields: Record<string, unknown> = {};
  /** Lässt offene Antworten los, damit der Server enden kann. */
  readonly stop: () => void;
  private readonly stopped: Promise<void>;
  private readonly codes = new Map<string, string>();
  private readonly refreshTokens = new Set<string>();

  constructor(private readonly privateKey: string) {
    ({ promise: this.stopped, resolve: this.stop } = Promise.withResolvers<void>());
  }

  /** Frischer Autorisierungscode, gilt einmal. */
  code(sub: string): string {
    const code = `GEHEIM-code-${crypto.randomUUID()}`;
    this.codes.set(code, sub);
    return code;
  }

  readonly handle = async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: APPLE,
        authorization_endpoint: `${APPLE}/auth/authorize`,
        token_endpoint: `${APPLE}/auth/token`,
        jwks_uri: `${APPLE}/auth/keys`,
        id_token_signing_alg_values_supported: ["RS256"],
      });
    }
    if (pathname === "/auth/keys") {
      const jwk = await exportJWK(keys.publicKey);
      return Response.json({ keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }] });
    }
    const form = Object.fromEntries(new URLSearchParams(await req.text()));
    this.received.push({ path: pathname, form });
    if (this.broken?.path === pathname) {
      const { status } = this.broken;
      if (status === "silent") {
        await this.stopped;
        return new Response(null, { status: 503 });
      }
      return Response.json({ error: "GEHEIM-apple-fehler" }, { status });
    }
    if (!await this.isClient(form)) return Response.json({ error: "invalid_client" }, { status: 400 });
    if (pathname === "/auth/token") return await this.exchange(form);
    if (pathname === "/auth/revoke") {
      // Wie Apple: auch ein unbekanntes Token ergibt 200.
      if (this.refreshTokens.delete(form.token ?? "")) this.revoked.push(form.token!);
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };

  private async isClient({ client_id, client_secret = "" }: Record<string, string>): Promise<boolean> {
    try {
      const { protectedHeader, payload } = await jwtVerify(client_secret, await publicKey(this.privateKey), {
        issuer: TEAM_ID,
        subject: BUNDLE_ID,
        audience: APPLE,
        algorithms: ["ES256"],
        requiredClaims: ["iat", "exp"],
      });
      return client_id === BUNDLE_ID && protectedHeader.kid === KEY_ID &&
        payload.exp! - payload.iat! <= 15_777_000;
    } catch {
      return false;
    }
  }

  private async exchange({ grant_type, code = "" }: Record<string, string>): Promise<Response> {
    const sub = this.codes.get(code);
    if (grant_type !== "authorization_code" || !sub) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    this.codes.delete(code);
    const refresh_token = `GEHEIM-refresh-${crypto.randomUUID()}`;
    this.refreshTokens.add(refresh_token);
    return Response.json({
      access_token: `GEHEIM-access-${crypto.randomUUID()}`,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token,
      id_token: await idToken({ sub }),
      ...this.exchangeFields,
    });
  }
}
