// Prüft das Token der App. Der Zugang für eine fremde KI kommt in S3 dazu.
import { verifyAuth } from "@supabase/server/core";
import { type Admin, adminClient } from "./db.ts";
import { ApiError } from "./http.ts";
import { type AccountState, accountState } from "./quota.ts";

export interface AppCaller {
  userId: string;
  account: AccountState;
  admin: Admin;
}

/** Lokal heißt der Server innen anders als im Token. Am echten Projekt reicht SUPABASE_URL. */
function issuer(): string {
  return Deno.env.get("AUTH_ISSUER") ?? `${Deno.env.get("SUPABASE_URL")}/auth/v1`;
}

/**
 * Unterschrift, `iss`, `exp`, `aud`, kein `client_id`, Konto vorhanden. Ob es gesperrt ist, prüft der Aufrufer,
 * weil Löschen immer geht. 401 kommt nur bei schlechtem Token oder fehlendem Konto, nie bei einer Störung:
 * Die App dürfte bei 401 ihr Konto verwerfen.
 */
export async function requireApp(req: Request): Promise<AppCaller> {
  const { data, error } = await verifyAuth(req, {
    auth: "user",
    audience: "authenticated",
    issuer: issuer(),
  });
  if (error) throw new ApiError(error.status === 401 ? "unauthorized" : "internal");

  const claims = data.jwtClaims as Record<string, unknown> | null;
  if (!claims || typeof claims.sub !== "string" || "client_id" in claims) throw new ApiError("unauthorized");

  const admin = adminClient();
  const account = await accountState(admin, claims.sub);
  if (!account) throw new ApiError("unauthorized");
  return { userId: claims.sub, account, admin };
}
