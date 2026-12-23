// Antworten, in allen Functions gleich.

const STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  blocked: 403,
  model_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  revision_changed: 409,
  app_outdated: 409,
  conversation_too_long: 413,
  busy: 429,
  photo_limit: 429,
  quota_used: 429,
  internal: 500,
  unavailable: 502,
  ai_off: 503,
  budget_used: 503,
  overloaded: 503,
  timeout: 504,
} as const;

export type ErrorCode = keyof typeof STATUS;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(STATUS, value);
}

interface ErrorDetails {
  resets_at?: string;
  /** Nur bei `revision_changed`: die Fassung, mit der die App neu senden soll. */
  revision?: string;
}

/** Bricht die Anfrage mit einem festen Code ab. Trägt nie einen fremden Fehlertext. */
export class ApiError extends Error {
  constructor(readonly code: ErrorCode, readonly details: ErrorDetails = {}) {
    super(code);
  }
}

export function errorBody({ code, details }: ApiError) {
  return { type: "error", code, ...details };
}

export function errorResponse(error: ApiError): Response {
  return Response.json(errorBody(error), { status: STATUS[error.code] });
}
