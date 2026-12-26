// Liest und prüft, was die App schickt. Was hier durchgeht, wird unverändert weitergereicht.
import type Anthropic from "@anthropic-ai/sdk";
import { CONTRACTS } from "../../../vertrag/fassungen.ts";
import { CARDS_MODEL, MODELS } from "../_shared/anthropic.ts";
import { fields, type Json, readJson, reject, text } from "../_shared/body.ts";
import { assistantTools, type Contract, contractOf } from "../_shared/catalog.ts";
import { ApiError } from "../_shared/http.ts";
import { fits } from "../_shared/schema.ts";
import { isPhoto } from "./photo.ts";
import { isPersona, type Persona, PROMPT_NUMBER } from "./prompts.ts";
import { briefOf, isAllowedContext, isAllowedResult } from "./results.ts";

const MAX_BYTES = 6_000_000;
const MAX_MESSAGES = 160;
const MAX_IMAGES = 3;

export interface Question {
  kind: "chat" | "meal" | "cards" | "research";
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

function list(value: unknown): unknown[] {
  return Array.isArray(value) && value.length > 0 ? value : reject();
}

export async function readQuestion(req: Request): Promise<Question> {
  return checkQuestion(await readJson(req, MAX_BYTES, "conversation_too_long"));
}

export function checkQuestion(value: unknown, held: Record<number, Contract> = CONTRACTS): Question {
  if ((value as Json | null)?.kind === "research") return research(value as Json, held);
  const isCards = (value as Json | null)?.kind === "cards";
  const body = fields(
    value,
    ["kind", "contract", "messages"],
    isCards ? [] : ["revision", "model", "persona"],
  );
  if (body.kind !== "chat" && body.kind !== "meal" && !isCards) reject();
  if (!Number.isInteger(body.contract)) reject();
  const contract = contractOf(body.contract as number, held);
  const revision = `${body.contract}.${PROMPT_NUMBER}`;
  if (isCards) return cards(body.messages, contract, revision);
  if (body.revision !== undefined) {
    if (!/^[0-9]{1,6}\.[0-9]{1,6}$/.test(text(body.revision))) reject();
    if (body.revision !== revision) throw new ApiError("revision_changed", { revision });
  }

  const messages = list(body.messages);
  if (messages.length > MAX_MESSAGES) throw new ApiError("conversation_too_long");
  // Der Verlauf kann älter sein als die Fassung der Anfrage.
  const contracts = Object.values(held);
  const tools = new Set(contracts.flatMap((one) => assistantTools(one).map((tool) => tool.name)));
  const images: { message: number; length: number }[] = [];
  /** Kennung des Aufrufs → Aktion. */
  const calls = new Map<unknown, string>();
  messages.forEach((message, index) => {
    const { role, content } = fields(message, ["role", "content"]);
    for (const block of list(content)) {
      if (role === "assistant") checkAssistantBlock(block, tools, calls);
      else if (role !== "user") reject();
      else if ((block as Json | null)?.type === "image") {
        images.push({ message: index, length: checkImage(block) });
      } else checkUserBlock(block, calls, contracts);
    }
  });
  if (images.length > MAX_IMAGES) reject();
  checkContext(messages[0] as Json, contracts);

  const roles = messages.map((message) => (message as Json).role);
  if (roles[0] !== "user" || roles.at(-1) !== "user") reject();
  // Eine Mahlzeit ist eine einzelne Nachricht mit höchstens einem Foto, kein Gespräch.
  if (body.kind === "meal") {
    const blocks = (messages[0] as Json).content as Json[];
    if (messages.length > 1 || images.length > 1) reject();
    if (blocks.some(({ type }) => type === "tool_result")) reject();
  }

  const lastAnswer = roles.lastIndexOf("assistant");
  const imageBytes = images.reduce((sum, { length }) => sum + length, 0);
  return {
    kind: body.kind as "chat" | "meal",
    contract,
    revision,
    model: body.kind === "meal" ? MODELS.standard : chosenModel(body.model),
    persona: body.kind === "meal" ? "calm" : isPersona(body.persona) ? body.persona : reject(),
    messages: messages as Anthropic.MessageParam[],
    newImages: images.filter(({ message }) => message > lastAnswer).length,
    textBytes: new TextEncoder().encode(JSON.stringify(messages)).length - imageBytes,
  };
}

/** Genau eine Nachricht mit genau einem Text, der Kurzfassung. Weiter geht, was geprüft ist, nicht der Text der App. */
function cards(messages: unknown, contract: Contract, revision: string): Question {
  const [message, ...more] = list(messages);
  const { role, content } = fields(message, ["role", "content"]);
  const [block, ...others] = list(content);
  const { type, text: brief } = fields(block, ["type", "text"]);
  if (more.length > 0 || role !== "user" || others.length > 0 || type !== "text") reject();
  const checked = briefOf(text(brief), contract) ?? reject();
  return {
    ...{ kind: "cards", model: CARDS_MODEL, persona: "calm", newImages: 0, contract, revision },
    messages: [{ role: "user", content: [{ type: "text", text: checked }] }],
    textBytes: new TextEncoder().encode(checked).length,
  };
}

/** Nur die Frage. Sie ist frei wählbar, deshalb prüft hier niemand ihren Inhalt: Die Person hat sie gelesen und abgeschickt. */
function research(value: Json, held: Record<number, Contract>): Question {
  const { contract: number, question } = fields(value, ["kind", "contract", "question"]);
  if (!Number.isInteger(number)) reject();
  const contract = contractOf(number as number, held);
  const form = contract.aktionen.research?.request;
  if (!form || !fits(value, form) || text(question).trim() === "") reject();
  return {
    ...{ kind: "research", model: MODELS.standard, persona: "calm", newImages: 0, contract },
    revision: `${number}.${PROMPT_NUMBER}`,
    messages: [{ role: "user", content: [{ type: "text", text: question as string }] }],
    textBytes: new TextEncoder().encode(question as string).length,
  };
}

function chosenModel(choice: unknown): string {
  return choice === "standard" || choice === "thorough" ? MODELS[choice] : reject();
}

/** Vor der ersten Frage steht der Block der App mit der Übersicht. Die Frage selbst ist der letzte Text und frei. */
function checkContext(first: Json, contracts: Contract[]): void {
  const texts = (first.content as Json[]).filter(({ type }) => type === "text");
  if (!texts.slice(0, -1).every(({ text }) => isAllowedContext(text as string, contracts))) reject();
}

function checkUserBlock(value: unknown, calls: Map<unknown, string>, contracts: Contract[]): void {
  const type = (value as Json | null)?.type;
  if (type === "text") {
    const block = fields(value, ["type", "text"]);
    if (text(block.text).trim() === "") reject();
  } else if (type === "tool_result") {
    const block = fields(value, ["type", "tool_use_id", "content"], ["is_error"]);
    const action = calls.get(block.tool_use_id) ?? reject();
    if (block.is_error !== undefined && typeof block.is_error !== "boolean") reject();
    if (!isAllowedResult(text(block.content), action, contracts)) reject();
  } else reject();
}

/** Felder wie in der Antwort von Anthropic, weil die App ihre Blöcke unverändert zurückschickt. */
function checkAssistantBlock(value: unknown, tools: Set<string>, calls: Map<unknown, string>): void {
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
    if (!tools.has(text(block.name))) reject();
    calls.set(text(block.id), block.name as string);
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
