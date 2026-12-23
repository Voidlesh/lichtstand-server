// Zugang zu Anthropic. Fehler werden hier zu unseren Codes, ihr Text verlässt diese Datei nicht.
import Anthropic, { APIError } from "@anthropic-ai/sdk";
import { ApiError, type ErrorCode } from "./http.ts";
import { log } from "./log.ts";

/** Auswahl der App → Modell. Welche Stufe was darf und was es kostet, steht in SQL. */
export const MODELS = { standard: "claude-sonnet-5-6", thorough: "claude-opus-5-6" } as const;

/**
 * `ANTHROPIC_BASE_URL` gibt es nur in Tests. Keine stillen Wiederholungen: Jeder Aufruf kann Geld kosten,
 * und ein wiederholtes Anlegen erzeugt ein zweites Profil. `logLevel` aus, sonst schreibt das Paket selbst.
 */
export function anthropicClient(): Anthropic {
  return new Anthropic({
    apiKey: Deno.env.get("ANTHROPIC_API_KEY") ?? "",
    baseURL: Deno.env.get("ANTHROPIC_BASE_URL") ?? "https://api.anthropic.com",
    maxRetries: 0,
    logLevel: "off",
  });
}

/** Hat Anthropic die Anfrage mit einem Fehler beantwortet? Dann hat das Modell nicht gerechnet. */
export function wasRefusedByApi(caught: unknown): boolean {
  return caught instanceof APIError && caught.status !== undefined;
}

/** Fehler, der nach dem Status 200 als Ereignis im Strom kommt. */
export function streamError(data: string, headers: Headers): APIError {
  const body = JSON.parse(data);
  return new APIError(undefined, body, undefined, headers, body?.error?.type);
}

export function fromAnthropic(caught: unknown, revision?: string): ApiError {
  if (caught instanceof ApiError) return caught;
  if (!(caught instanceof APIError)) return new ApiError("unavailable");
  log("anthropic_error", { status: caught.status, error_type: caught.type, request_id: caught.requestID });
  const code = errorCode(caught);
  return new ApiError(code, code === "revision_changed" && revision ? { revision } : {});
}

/**
 * Zwei Fehler haben keinen eigenen Code, nur ihr Text unterscheidet sie von einer falschen Anfrage:
 * - die selbst gesetzte Monatsgrenze (docs: api/rate-limits, „Setting your own spend limit“)
 * - Denkblöcke, die nicht mehr zum Gespräch passen (docs: preserved-thinking/fix-bound-to-a-different-conversation)
 */
function errorCode({ status, type, errorCode, apiMessage }: APIError): ErrorCode {
  if (errorCode === "enforced_spend_limit_reached") return "budget_used";
  // Mitten im Strom gibt es keinen Status, nur die Art.
  if (status === 429 || status === 529 || type === "overloaded_error" || type === "rate_limit_error") {
    return "overloaded";
  }
  if (status === 400 && apiMessage) {
    if (/^You have reached your specified (workspace )?API usage limits/.test(apiMessage)) {
      return "budget_used";
    }
    if (apiMessage.includes("The block is bound to a different conversation")) return "revision_changed";
  }
  return "unavailable";
}
