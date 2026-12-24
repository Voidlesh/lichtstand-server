// Einladungscode: 10 Zeichen ohne verwechselbare, gezeigt als XXXXX-XXXXX.

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newCode(): string {
  let code = "";
  while (code.length < 10) {
    const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
    // Über dem letzten Vielfachen verwerfen, sonst kämen manche Zeichen häufiger vor.
    if (byte < 256 - (256 % ALPHABET.length)) code += ALPHABET[byte % ALPHABET.length];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Gleiche Regel wie `intern.invite_hash`. */
export async function hashCode(code: string): Promise<string> {
  const bytes = new TextEncoder().encode(code.replaceAll("-", "").toUpperCase());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
