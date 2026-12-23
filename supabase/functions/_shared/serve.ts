// Rahmen für jede Function: Fehler werden zu Codes, jede Anfrage ergibt eine Protokollzeile.
import { ApiError, errorResponse } from "./http.ts";
import { log } from "./log.ts";

export function handle(route: (req: Request) => Promise<Response>): (req: Request) => Promise<Response> {
  return async (req) => {
    const start = performance.now();
    let code: ApiError["code"] | undefined;
    let response: Response;
    try {
      response = await route(req);
    } catch (caught) {
      const error = caught instanceof ApiError ? caught : new ApiError("internal");
      code = error.code;
      response = errorResponse(error);
    }
    log("request", { status: response.status, code, ms: Math.round(performance.now() - start) });
    return response;
  };
}
