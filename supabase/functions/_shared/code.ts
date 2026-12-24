// Codes zum Abtippen: Zeichen, die man nicht verwechselt, mit Strich in der Mitte.
import { toHex } from "./bytes.ts";

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Einladung: 10 Zeichen. Verbinden einer KI: 8 Zeichen. */
export function newCode(length = 10): string {
  let code = "";
  while (code.length < length) {
    const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
    // Über dem letzten Vielfachen verwerfen, sonst kämen manche Zeichen häufiger vor.
    if (byte < 256 - (256 % ALPHABET.length)) code += ALPHABET[byte % ALPHABET.length];
  }
  return `${code.slice(0, length / 2)}-${code.slice(length / 2)}`;
}

/** Gleiche Regel wie `intern.invite_hash`. */
export function hashCode(code: string): Promise<string> {
  return sha256(code.replaceAll("-", "").toUpperCase());
}

export async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return toHex(digest);
}
