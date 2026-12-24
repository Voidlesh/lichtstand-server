// Die zwei Aufrufe der Seite. Sie hat kein Konto und beweist sich nur mit dem Code und danach mit `poll`.
import { fields, readJson, text } from "../_shared/body.ts";
import { toHex } from "../_shared/bytes.ts";
import { hashCode, sha256 } from "../_shared/code.ts";
import { open } from "../_shared/crypto.ts";
import { type Admin, adminClient, unwrap } from "../_shared/db.ts";
import { ApiError, errorResponse, isErrorCode } from "../_shared/http.ts";
import { serviceOf } from "../_shared/redirects.ts";

const MAX_BYTES = 2_000;

export const isPageCall = (path: string) => path === "claim" || path === "poll";

type PageRoute = (req: Request, admin: Admin) => Promise<Response>;

/** Nur unsere Seite darf aus einem Browser fragen. Fehler brauchen die Kopfzeilen auch, sonst liest sie sie nicht. */
export async function withPage(req: Request, route: PageRoute): Promise<Response> {
  const page = Deno.env.get("PAGE_ORIGIN");
  if (!page) throw new ApiError("internal");
  let response: Response;
  if (req.headers.get("origin") !== page) response = errorResponse(new ApiError("invalid_request"));
  else if (req.method === "OPTIONS") response = new Response(null, { status: 204 });
  else if (req.method !== "POST") response = errorResponse(new ApiError("method_not_allowed"));
  else {
    response = await route(req, adminClient()).catch((caught) =>
      errorResponse(caught instanceof ApiError ? caught : new ApiError("internal"))
    );
  }
  response.headers.set("access-control-allow-origin", page);
  response.headers.set("access-control-allow-headers", "content-type");
  response.headers.set("access-control-max-age", "600");
  response.headers.set("cache-control", "no-store");
  response.headers.set("vary", "origin");
  return response;
}

export async function claim(req: Request, admin: Admin): Promise<Response> {
  const body = fields(await readJson(req, MAX_BYTES, "invalid_request"), ["authorization_id", "code"]);
  const authorization = text(body.authorization_id);
  const poll = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const number = randomNumber();
  // Die Adresse kommt von Supabase Auth, nicht von der Seite.
  const request = unwrap(await admin.rpc("oauth_request", { p_authorization: authorization }));
  const result = unwrap(
    await admin.rpc("claim_pairing", {
      p_code_hash: await hashCode(text(body.code).replace(/\s/g, "")),
      p_authorization: authorization,
      p_address_allowed: request !== null && serviceOf(request.redirect_uri) !== null,
      p_number: number,
      p_poll_hash: await sha256(poll),
    }),
  );
  if (result === "claimed") return Response.json({ poll, number });
  throw new ApiError(isErrorCode(result) ? result : "internal");
}

/** 10 bis 99, jede gleich wahrscheinlich. */
function randomNumber(): number {
  const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
  return byte < 180 ? 10 + byte % 90 : randomNumber();
}

export async function poll(req: Request, admin: Admin): Promise<Response> {
  const body = fields(await readJson(req, MAX_BYTES, "invalid_request"), ["poll"]);
  const result = unwrap(await admin.rpc("poll_pairing", { p_poll_hash: await sha256(text(body.poll)) }));
  if (!("redirect" in result)) return Response.json(result);
  const redirect_url = await open(result.user, `pairing:${result.id}`, result.redirect);
  return Response.json({ state: "approved", redirect_url });
}
