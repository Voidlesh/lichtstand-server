// Liest den Inhalt einer Anfrage. Unbekannte Felder sind immer ein Fehler.
import { ApiError, type ErrorCode } from "./http.ts";

export type Json = Record<string, unknown>;

export function reject(): never {
  throw new ApiError("invalid_request");
}

export function fields(value: unknown, required: string[], optional: string[] = []): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) reject();
  const keys = Object.keys(value);
  if (!required.every((key) => keys.includes(key))) reject();
  if (!keys.every((key) => required.includes(key) || optional.includes(key))) reject();
  return value as Json;
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : reject();
}

/** Wie `readJson`, aber eine Anfrage ganz ohne Inhalt ergibt `null`. */
export async function readOptionalJson(
  req: Request,
  maxBytes: number,
  tooLarge: ErrorCode,
): Promise<unknown> {
  const body = await readText(req, maxBytes, tooLarge);
  return body === "" ? null : parse(body);
}

export async function readJson(req: Request, maxBytes: number, tooLarge: ErrorCode): Promise<unknown> {
  return parse(await readText(req, maxBytes, tooLarge));
}

/** Bricht ab, sobald es zu viel wird, auch wenn `content-length` fehlt oder lügt. */
async function readText(req: Request, maxBytes: number, tooLarge: ErrorCode): Promise<string> {
  if (Number(req.headers.get("content-length")) > maxBytes) throw new ApiError(tooLarge);
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  for await (const chunk of req.body ?? []) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new ApiError(tooLarge);
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    reject();
  }
}
