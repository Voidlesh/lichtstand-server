// Prüft Token. Die App und eine verbundene KI haben verschiedene, keines gilt für beide.
import { verifyAuth } from "@supabase/server/core";
import { type Admin, adminClient, type ConnectionState, unwrap } from "./db.ts";
import { ApiError } from "./http.ts";
import { type AccountState, accountState } from "./quota.ts";

export interface AppCaller {
  userId: string;
  account: AccountState;
  admin: Admin;
}

/** Lokal heißt der Server innen anders als im Token. Am echten Projekt reicht SUPABASE_URL. */
export function issuer(): string {
  return Deno.env.get("AUTH_ISSUER") ?? `${Deno.env.get("SUPABASE_URL")}/auth/v1`;
}

/** Immer von der Adresse: `SUPABASE_JWKS` in der Umgebung könnte nach einem Schlüsselwechsel veraltet sein. */
function signingKeys(): URL {
  return new URL(`${Deno.env.get("SUPABASE_URL")}/auth/v1/.well-known/jwks.json`);
}

/** Adresse unseres MCP-Servers von außen. Steht als `aud` in jedem Token einer KI (`intern.set_audience`). */
export function mcpUrl(): string {
  return issuer().replace(/\/auth\/v1$/, "/functions/v1/mcp");
}

/** 401 heißt schlechtes oder abgelaufenes Token, eine Störung ist 500. */
async function verifiedClaims(
  req: Request,
  audience: string,
): Promise<Record<string, unknown> & { sub: string }> {
  const { data, error } = await verifyAuth(req, {
    auth: "user",
    audience,
    issuer: issuer(),
    env: { jwks: signingKeys() },
  });
  if (error) throw new ApiError(error.status === 401 ? "unauthorized" : "internal");
  const claims = data.jwtClaims as Record<string, unknown> | null;
  if (!claims || typeof claims.sub !== "string") throw new ApiError("unauthorized");
  return { ...claims, sub: claims.sub };
}

/**
 * Unterschrift, `iss`, `exp`, `aud`, kein `client_id`, Konto vorhanden. Ob es gesperrt ist, prüft der Aufrufer,
 * weil Löschen immer geht. Die App erneuert bei 401 zuerst ihr Token und verwirft ihr Konto nie allein deswegen.
 */
export async function requireApp(req: Request): Promise<AppCaller> {
  const claims = await verifiedClaims(req, "authenticated");
  if ("client_id" in claims) throw new ApiError("unauthorized");
  const admin = adminClient();
  const account = await accountState(admin, claims.sub);
  if (!account) throw new ApiError("unauthorized");
  return { userId: claims.sub, account, admin };
}

export interface ConnectionCaller {
  userId: string;
  connection: ConnectionState;
  admin: Admin;
}

/** Wie oben, aber nur mit `client_id`, für unseren MCP-Server ausgestellt und mit einer Verbindung, die noch gilt. */
export async function requireConnection(req: Request): Promise<ConnectionCaller> {
  const { sub, client_id, iat } = await verifiedClaims(req, mcpUrl());
  if (typeof client_id !== "string" || typeof iat !== "number") throw new ApiError("unauthorized");
  const admin = adminClient();
  const connection = unwrap(
    await admin.rpc("connection_state", {
      p_user: sub,
      p_client: client_id,
      p_issued: new Date(iat * 1000).toISOString(),
    }),
  );
  if (!connection) throw new ApiError("unauthorized");
  return { userId: sub, connection, admin };
}
