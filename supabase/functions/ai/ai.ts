// POST /ai: Gespräch und Essensschätzung. Reservieren, dann aufrufen, dann abschließen.
import { requireApp } from "../_shared/auth.ts";
import { ApiError } from "../_shared/http.ts";
import { attributionOf } from "../_shared/profile.ts";
import { beginRequest } from "../_shared/quota.ts";
import { answer } from "./answer.ts";
import { readQuestion } from "./question.ts";

export async function ai(req: Request): Promise<Response> {
  if (!/^\/ai\/?$/.test(new URL(req.url).pathname)) throw new ApiError("not_found");
  if (req.method !== "POST") throw new ApiError("method_not_allowed");

  const { userId, admin } = await requireApp(req);
  const question = await readQuestion(req);
  const attribution = await attributionOf(admin, userId);
  const { kind, model, newImages } = question;
  const requestId = await beginRequest(admin, userId, kind, model, newImages);
  return answer({ admin, userId, requestId, attribution, question });
}
