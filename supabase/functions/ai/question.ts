// Liest und prüft, was die App schickt. Was hier durchgeht, wird unverändert weitergereicht.
import type Anthropic from "@anthropic-ai/sdk";
import { MODELS } from "../_shared/anthropic.ts";
import { assistantTools, type Contract, contractOf } from "../_shared/catalog.ts";
import { ApiError } from "../_shared/http.ts";
import { isPhoto } from "./photo.ts";
import { isPersona, type Persona, PROMPT_NUMBER } from "./prompts.ts";

const MAX_BYTES = 6_000_000;
const MAX_MESSAGES = 160;
const MAX_IMAGES = 3;

export interface Question {
  kind: "chat" | "meal";
  model: string;
  contract: Contract;
  revision: string;
  persona: Persona;
  messages: Anthropic.MessageParam[];
  /** Bilder seit der letzten Antwort. Ältere schickt das Gespräch nur wieder mit. */
  newImages: number;
  /** Länge in UTF-8 ohne Bilddaten. Kein Token ist kürzer als ein Byte. */
  textBytes: number;
}

type Json = Record<string, unknown>;

function reject(): never {
  throw new ApiError("invalid_request");
}

function fields(value: unknown, required: string[], optional: string[] = []): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) reject();
  const keys = Object.keys(value);
  if (!required.every((key) => keys.includes(key))) reject();
  if (!keys.every((key) => required.includes(key) || optional.includes(key))) reject();
  return value as Json;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : reject();
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) && value.length > 0 ? value : reject();
}

export async function readQuestion(req: Request): Promise<Question> {
  const body = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    reject();
  }
  return checkQuestion(parsed);
}

async function readBody(req: Request): Promise<string> {
  if (Number(req.headers.get("content-length")) > MAX_BYTES) throw new ApiError("conversation_too_long");
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  for await (const chunk of req.body ?? []) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new ApiError("conversation_too_long");
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export function checkQuestion(value: unknown, pickContract = contractOf): Question {
  const body = fields(value, ["kind", "contract", "messages"], ["revision", "model", "persona"]);
  if (body.kind !== "chat" && body.kind !== "meal") reject();
  if (!Number.isInteger(body.contract)) reject();
  const contract = pickContract(body.contract as number);
  const revision = `${body.contract}.${PROMPT_NUMBER}`;
  if (body.revision !== undefined) {
    if (!/^[0-9]{1,6}\.[0-9]{1,6}$/.test(text(body.revision))) reject();
    if (body.revision !== revision) throw new ApiError("revision_changed", { revision });
  }

  const messages = list(body.messages);
  if (messages.length > MAX_MESSAGES) throw new ApiError("conversation_too_long");
  const tools = new Set(assistantTools(contract).map((tool) => tool.name));
  const images: { message: number; length: number }[] = [];
  messages.forEach((message, index) => {
    const { role, content } = fields(message, ["role", "content"]);
    for (const block of list(content)) {
      if (role === "assistant") checkAssistantBlock(block, tools);
      else if (role !== "user") reject();
      else if ((block as Json | null)?.type === "image") {
        images.push({ message: index, length: checkImage(block) });
      } else checkUserBlock(block);
    }
  });
  if (images.length > MAX_IMAGES) reject();

  const roles = messages.map((message) => (message as Json).role);
  if (roles[0] !== "user" || roles.at(-1) !== "user") reject();
  // Eine Mahlzeit ist eine einzelne Nachricht mit höchstens einem Foto, kein Gespräch.
  if (body.kind === "meal" && (messages.length > 1 || images.length > 1)) reject();

  const lastAnswer = roles.lastIndexOf("assistant");
  const imageBytes = images.reduce((sum, { length }) => sum + length, 0);
  return {
    kind: body.kind,
    contract,
    revision,
    model: body.kind === "meal" ? MODELS.standard : chosenModel(body.model),
    persona: body.kind === "meal" ? "calm" : isPersona(body.persona) ? body.persona : reject(),
    messages: messages as Anthropic.MessageParam[],
    newImages: images.filter(({ message }) => message > lastAnswer).length,
    textBytes: new TextEncoder().encode(JSON.stringify(messages)).length - imageBytes,
  };
}

function chosenModel(choice: unknown): string {
  return choice === "standard" || choice === "thorough" ? MODELS[choice] : reject();
}

function checkUserBlock(value: unknown): void {
  const type = (value as Json | null)?.type;
  if (type === "text") {
    const block = fields(value, ["type", "text"]);
    if (text(block.text).trim() === "") reject();
  } else if (type === "tool_result") {
    const block = fields(value, ["type", "tool_use_id", "content"], ["is_error"]);
    text(block.tool_use_id);
    if (block.is_error !== undefined && typeof block.is_error !== "boolean") reject();
    if (namesPrivateArea(text(block.content))) reject();
  } else reject();
}

/** Felder wie in der Antwort von Anthropic, weil die App ihre Blöcke unverändert zurückschickt. */
function checkAssistantBlock(value: unknown, tools: Set<string>): void {
  const type = (value as Json | null)?.type;
  if (type === "text") {
    const block = fields(value, ["type", "text"], ["citations"]);
    text(block.text);
    if (block.citations !== undefined && block.citations !== null) reject();
  } else if (type === "thinking") {
    const block = fields(value, ["type", "thinking", "signature"]);
    text(block.thinking);
    text(block.signature);
  } else if (type === "redacted_thinking") {
    text(fields(value, ["type", "data"]).data);
  } else if (type === "tool_use") {
    const block = fields(value, ["type", "id", "name", "input"], ["caller"]);
    text(block.id);
    if (!tools.has(text(block.name))) reject();
    if (typeof block.input !== "object" || block.input === null || Array.isArray(block.input)) reject();
    if (block.caller !== undefined && fields(block.caller, ["type"]).type !== "direct") reject();
  } else reject();
}

/** Gibt die Länge der Bilddaten zurück. */
function checkImage(value: unknown): number {
  const { source } = fields(value, ["type", "source"]);
  const { type, media_type, data } = fields(source, ["type", "media_type", "data"]);
  if (type !== "base64" || media_type !== "image/jpeg" || !isPhoto(text(data))) reject();
  return (data as string).length;
}

const PRIVATE_AREA =
  /^(cycle|menstrua\w*|period_days|fertil\w*|lab|labs|lab_\w+|laboratory\w*|glucose\w*|blood_(glucose|sugar|pressure)\w*|systolic\w*|diastolic\w*)$/;

/**
 * Zyklus, Laborwerte, Blutzucker und Blutdruck gehen nie an die KI, auch nicht der Hinweis, dass es sie gibt.
 * Die App liefert sie nicht. Taucht doch ein Feld oder eine Kennung mit so einem Namen auf, ist sie fehlerhaft.
 */
function namesPrivateArea(content: string): boolean {
  let found = false;
  const look = (name: string) => {
    const snake = name.replace(/([a-z])([A-Z])/g, "$1_$2").replaceAll("-", "_").toLowerCase();
    if (PRIVATE_AREA.test(snake)) found = true;
  };
  try {
    JSON.parse(content, (key, value) => {
      look(key);
      if (typeof value === "string") look(value);
      return value;
    });
  } catch {
    return false; // Kein JSON, zum Beispiel eine kurze Fehlermeldung der App.
  }
  return found;
}
