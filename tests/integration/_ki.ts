// Gemeinsames für die Tests der Function `ai`: Anfragen bauen, Ströme lesen.
import { FakeAnthropic } from "../nachgestellt/anthropic.ts";
import { callFunction, test } from "./_hilfe.ts";

/** Wie `test`, dazu ein frisches nachgestelltes Anthropic. */
export function testAi(name: string, fn: (anthropic: FakeAnthropic) => Promise<void>): void {
  test(name, async () => {
    const anthropic = new FakeAnthropic();
    try {
      await fn(anthropic);
    } finally {
      await anthropic.stop();
    }
  });
}

// deno-lint-ignore no-explicit-any
export type Json = Record<string, any>;

export const say = (text: string): Json => ({ role: "user", content: [{ type: "text", text }] });
export const image = (data: string): Json => ({
  type: "image",
  source: { type: "base64", media_type: "image/jpeg", data },
});

export const chat = (change: Json = {}): Json => ({
  kind: "chat",
  contract: 1,
  model: "standard",
  persona: "calm",
  messages: [say("GEHEIM-frage: Wie habe ich geschlafen?")],
  ...change,
});

export const meal = (content: Json[] = say("Schätze diese Mahlzeit: GEHEIM-brot").content): Json => ({
  kind: "meal",
  contract: 1,
  messages: [{ role: "user", content }],
});

/** Kleinstes JPEG mit den gewünschten Maßen, aufgefüllt auf `bytes`. Nur der Kopf zählt. */
export function jpeg(width: number, height: number, bytes = 200): string {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8];
  head.push(height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0);
  const data = new Uint8Array(bytes);
  data.set(head);
  let raw = "";
  for (let at = 0; at < data.length; at += 8192) raw += String.fromCharCode(...data.subarray(at, at + 8192));
  return btoa(raw);
}

export const send = (token: string, body: unknown, init: RequestInit = {}): Promise<Response> =>
  callFunction("ai", token, { method: "POST", body: JSON.stringify(body), ...init });

export interface Answer {
  status: number;
  text: string;
  events: { event: string; data: Json }[];
  /** Letztes Ereignis, ohne Strom die ganze Antwort. */
  last: Json;
}

export async function ask(token: string, body: unknown): Promise<Answer> {
  const response = await send(token, body);
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, text, events: [], last: JSON.parse(text) };
  const events = text.split("\n\n").filter((part) => part.startsWith("event: ")).map((part) => {
    const [event, data] = part.split("\ndata: ");
    return { event: event!.slice("event: ".length), data: JSON.parse(data!) };
  });
  return { status: 200, text, events, last: events.at(-1)!.data };
}

/** Setzt die Antwort zusammen wie die App, jedes Feld so, wie es kam. */
export function assistantMessage({ events }: Answer): Json {
  const content: Json[] = [];
  const inputs: string[] = [];
  for (const { event, data } of events) {
    if (event === "content_block_start") content[data.index] = { ...data.content_block };
    if (event !== "content_block_delta") continue;
    const block = content[data.index]!;
    if (data.delta.type === "text_delta") block.text += data.delta.text;
    if (data.delta.type === "thinking_delta") block.thinking += data.delta.thinking;
    if (data.delta.type === "signature_delta") block.signature += data.delta.signature;
    if (data.delta.type === "input_json_delta") {
      inputs[data.index] = (inputs[data.index] ?? "") + data.delta.partial_json;
    }
  }
  inputs.forEach((input, index) => content[index]!.input = JSON.parse(input));
  return { role: "assistant", content };
}
