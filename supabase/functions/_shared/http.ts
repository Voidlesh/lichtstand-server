// Antworten, in allen Functions gleich.

const STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  blocked: 403,
  model_not_allowed: 403,
  not_found: 404,
  method_not_allowed: 405,
  busy: 429,
  photo_limit: 429,
  quota_used: 429,
  internal: 500,
  ai_off: 503,
  budget_used: 503,
} as const;

export type ErrorCode = keyof typeof STATUS;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(STATUS, value);
}

/** Bricht die Anfrage mit einem festen Code ab. Trägt nie einen fremden Fehlertext. */
export class ApiError extends Error {
  constructor(readonly code: ErrorCode, readonly resetsAt?: string) {
    super(code);
  }
}

export function errorResponse(error: ApiError): Response {
  const body = {
    type: "error",
    code: error.code,
    ...(error.resetsAt ? { resets_at: error.resetsAt } : {}),
  };
  return Response.json(body, { status: STATUS[error.code] });
}
