// Einzige Stelle, die etwas ins Protokoll schreibt. Nur feste Werte, nie Text aus Anfragen oder Fehlern.
import type { ErrorCode } from "./http.ts";

type LogEvent = "request" | "finish_failed" | "usage_missing";

interface LogFields {
  kind?: "chat" | "meal" | "cards" | "research";
  status?: number;
  code?: ErrorCode;
  ms?: number;
  /** Kennung des Kontos, wird auf 8 Zeichen gekürzt. */
  user?: string;
}

export function log(event: LogEvent, fields: LogFields = {}): void {
  const { kind, status, code, ms, user } = fields;
  console.log(JSON.stringify({ event, kind, status, code, ms, user: user?.slice(0, 8) }));
}
