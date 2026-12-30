// Einzige Stelle, die etwas ins Protokoll schreibt. Nur feste Werte, nie Text aus Anfragen oder Fehlern.
import type { ErrorCode } from "./http.ts";
import type { RequestKind } from "./quota.ts";

type LogEvent =
  | "request"
  | "answer"
  | "anthropic_error"
  | "profile_missing"
  | "profile_not_deleted"
  | "clients_not_deleted"
  | "apple_not_revoked"
  | "finish_failed"
  | "change_unreadable"
  | "usage_missing";

/** Wie eine Antwort der KI endete, wenn nicht mit einem Fehler von uns. */
export type AnswerEnd =
  | "complete"
  | "refusal"
  | "max_tokens"
  | "schema_enforcement_failed"
  | "pause_turn"
  | "hung_up";

const ERROR_TYPES = [
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "conflict_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "timeout_error",
  "overloaded_error",
] as const;

interface LogFields {
  kind?: RequestKind;
  status?: number;
  code?: ErrorCode | AnswerEnd;
  ms?: number;
  /** Kennung des Kontos, wird auf 8 Zeichen gekürzt. */
  user?: string;
  /** Fehlerart von Anthropic. Unbekanntes wird zu "other". */
  error_type?: string | null;
  /** Kennung des Aufrufs bei Anthropic. Hat sie nicht die bekannte Form, entfällt sie. */
  request_id?: string | null;
}

export function errorType(value: unknown): (typeof ERROR_TYPES)[number] | "other" {
  return ERROR_TYPES.find((type) => type === value) ?? "other";
}

export function log(event: LogEvent, fields: LogFields = {}): void {
  const { kind, status, code, ms, user, error_type, request_id } = fields;
  console.log(JSON.stringify({
    event,
    kind,
    status,
    code,
    ms,
    user: user?.slice(0, 8),
    error_type: error_type === undefined ? undefined : errorType(error_type),
    request_id: /^req_[A-Za-z0-9]{8,40}$/.test(request_id ?? "") ? request_id : undefined,
  }));
}
