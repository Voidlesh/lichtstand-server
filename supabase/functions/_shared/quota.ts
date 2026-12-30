// Umfang und Kontingent. Gerechnet wird nur in SQL (0002_kontingent.sql).
import { type Admin, unwrap } from "./db.ts";
import { ApiError, isErrorCode } from "./http.ts";
import { log } from "./log.ts";

export type RequestKind = "chat" | "meal" | "cards" | "research";

export interface AccountState {
  blocked: boolean;
  /** Stufe ohne KI: Erst ein Einladungscode schaltet sie frei. */
  needs_invite: boolean;
  /** Mit einem Apple-Konto verknüpft. */
  apple: boolean;
  features: { ai: boolean; sync: boolean; mcp_read: boolean; mcp_write: boolean };
  models: string[];
  quota: { used: number; resets_at: string };
  photos_left: number;
}

export interface Usage {
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
  /** Suchen im Netz, je Stück berechnet. */
  searches: number;
}

/** Null, wenn es das Konto nicht gibt. */
export async function accountState(admin: Admin, userId: string): Promise<AccountState | null> {
  return unwrap(await admin.rpc("account_state", { p_user: userId }));
}

/** Bucht die Reservierung und gibt die Kennung der Anfrage zurück. Wirft bei jeder Ablehnung. */
export async function beginRequest(
  admin: Admin,
  userId: string,
  kind: RequestKind,
  model: string,
  images: number,
): Promise<string> {
  // Mehr passt nicht in `int`, dann käme die Anfrage gar nicht bis in die SQL-Funktion.
  if (!Number.isInteger(images) || images < 0 || images > 2 ** 31 - 1) throw new ApiError("invalid_request");
  const result = unwrap(
    await admin.rpc("begin_request", {
      p_user: userId,
      p_kind: kind,
      p_model: model,
      p_images: images,
    }),
  );
  if (result.ok) return result.id;
  const details = result.resets_at ? { resets_at: result.resets_at } : {};
  throw new ApiError(isErrorCode(result.code) ? result.code : "internal", details);
}

/**
 * Bucht die echten Kosten. Immer in `EdgeRuntime.waitUntil`, damit es auch läuft, wenn die App aufgelegt hat.
 * Scheitert es oder fehlen die Zahlen (`null`), bleibt die Reservierung stehen: zu viel gezählt, nie zu wenig.
 */
export async function finishRequest(admin: Admin, requestId: string, usage: Usage | null): Promise<void> {
  if (!usage) return log("usage_missing");
  try {
    unwrap(await admin.rpc("finish_request", { p_id: requestId, p_usage: usage }));
  } catch {
    log("finish_failed");
  }
}

/**
 * Strom abgebrochen, bevor die Endzahlen da waren: gemeldete Eingabe plus Höchstlänge der Ausgabe.
 * Hat die KI noch keine Eingabe gemeldet, `null` übergeben und nie Nullen einsetzen.
 */
export function usageAfterAbort(
  reported: Omit<Usage, "output" | "searches"> | null,
  maxOutput: number,
): Usage | null {
  return reported && { ...reported, output: maxOutput, searches: 0 };
}
