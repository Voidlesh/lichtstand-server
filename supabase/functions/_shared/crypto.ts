// Verschlüsselt, was der Server über Gesundheit speichert. Schützt Datenbank und Sicherungen, nicht vor dem
// Betreiber: Der Server muss die Werte lesen können, um der KI zu antworten.
import { fromBase64, fromHex, toHex } from "./bytes.ts";
import { ApiError } from "./http.ts";

const NONCE_BYTES = 12;

/** Je Konto und Zweck ein eigener Schlüssel aus `DATA_KEY` (32 Byte, Base64). */
async function keyOf(
  info: string,
  algorithm: AesKeyGenParams | HmacKeyGenParams,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const secret = fromBase64(Deno.env.get("DATA_KEY") ?? "");
  if (secret.length !== 32) throw new ApiError("internal");
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode(info) },
    base,
    algorithm,
    false,
    usages,
  );
}

const sealingKey = (userId: string) =>
  keyOf(userId, { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]);

/** Erkennt gleiche Inhalte wieder, ohne sie zu verraten. Ein einfacher Hash ließe sich bei so wenigen Möglichkeiten erraten. */
export async function fingerprint(userId: string, text: string): Promise<string> {
  const key = await keyOf(`${userId}|fingerprint`, { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]);
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))));
}

/** Bindet den Inhalt an seine Zeile: In eine andere kopiert, lässt er sich nicht öffnen. */
const boundTo = (userId: string, place: string) => new TextEncoder().encode(`${userId}|${place}`);

/** `bytea` in der Schreibweise von Postgres. */
export async function seal(userId: string, place: string, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: boundTo(userId, place) },
    await sealingKey(userId),
    new TextEncoder().encode(text),
  );
  return `\\x${toHex(iv)}${toHex(new Uint8Array(sealed))}`;
}

export async function open(userId: string, place: string, stored: string): Promise<string> {
  const bytes = fromHex(stored.slice(2));
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, NONCE_BYTES), additionalData: boundTo(userId, place) },
    await sealingKey(userId),
    bytes.subarray(NONCE_BYTES),
  );
  return new TextDecoder().decode(plain);
}
