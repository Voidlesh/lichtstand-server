// Verbindet eine fremde KI mit einem Konto. Den Code zeigt die App, eingetippt wird er auf der Seite (seite/),
// erlaubt wird auf dem iPhone mit der Zahl, die nur auf der Seite steht. Ablauf: README, „Eigene KI verbinden“.
import { type AppCaller, requireApp } from "../_shared/auth.ts";
import { ApiError } from "../_shared/http.ts";
import { changeRights, disconnect, listConnections } from "./connections.ts";
import { claim, isPageCall, poll, withPage } from "./page.ts";
import { approve, confirm, current, deny, start } from "./pairings.ts";

export async function connect(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/connect\/?|\/$/g, "");
  if (isPageCall(path)) return withPage(req, path === "claim" ? claim : poll);

  const id = /^connections\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(path)?.[1];
  const methods = id ? CONNECTION : Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  if (!methods) throw new ApiError("not_found");
  const route = Object.hasOwn(methods, req.method) ? methods[req.method] : undefined;
  if (!route) throw new ApiError("method_not_allowed");
  return route(req, await requireApp(req), id ?? "");
}

type Route = (req: Request, caller: AppCaller, id: string) => Promise<Response>;

const CONNECTION: Record<string, Route> = { PATCH: changeRights, DELETE: disconnect };

const ROUTES: Record<string, Record<string, Route>> = {
  "pairings": { POST: start },
  "pairings/current": { GET: current },
  "confirm": { POST: confirm },
  "approve": { POST: approve },
  "deny": { POST: deny },
  "connections": { GET: listConnections },
};
