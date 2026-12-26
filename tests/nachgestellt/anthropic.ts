// deno-lint-ignore-file no-explicit-any
// Spielt die Schnittstelle von Anthropic: lehnt ab wie das Original und antwortet mit vorgegebenen Strömen.
// Grundlage: platform.claude.com/docs (Fassung 2026-10-21), Stand 24.12.2026.

type Json = Record<string, any>;

export interface Usage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  /** Suchen im Netz. Fehlt sie, meldet der Strom `null`. */
  web_search_requests?: number;
}

export const USAGE: Usage = {
  input_tokens: 2_100,
  cache_creation_input_tokens: 1_000,
  cache_read_input_tokens: 5_000,
  output_tokens: 88,
};

export type Block =
  | { type: "text"; text: string; citations?: Json[] }
  | { type: "server_tool_use"; id: string; name: string; input: Json }
  | { type: "web_search_tool_result"; tool_use_id: string; content: Json[] | Json }
  | { type: "thinking"; thinking: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Json };

export type Reply =
  | {
    content?: Block[];
    stop?: string;
    usage?: Partial<Usage>;
    /** Endzahlen in `message_delta`, wo sie von `usage` abweichen: Bei einer Suche steigt die Eingabe. */
    finalUsage?: Partial<Usage>;
    /** So viele ms kommt vor `message_start` nur `ping`. */
    startAfter?: number;
    /** So viele ms dauert jede Suche. */
    searchFor?: number;
    /** Nach den Endzahlen reißt der Strom ab, `message_stop` fehlt. */
    withoutStop?: boolean;
    /** Nach dem ersten Textstück: Strom endet, Verbindung reißt ab, es kommen nur noch `ping`, oder ein Fehler kommt als Ereignis. */
    then?: "end" | "break" | "hang" | { error: string; message: string };
  }
  | { status: number; type: string; message: string; error_code?: string }
  /** Ein Strom aus dem Vertrag, Wort für Wort. */
  | { raw: string }
  /** Kopfzeilen und `ping`, aber nie `message_start`. */
  | "pings"
  /** Verbindung kommt zustande, aber es kommt nie eine Antwort. */
  | "silent";

export interface Received {
  method: string;
  path: string;
  headers: Headers;
  body: Json;
  /** Wird wahr, wenn der Server den laufenden Strom abbricht. */
  aborted: boolean;
}

const PORT = 8787;

/** Unterschrift eines Denkblocks: gebunden an System, Werkzeuge und alles, was davor im Gespräch steht. */
async function sign(body: Json, before: Json[], thinking: string): Promise<string> {
  const plain = JSON.stringify([body.system ?? null, body.tools ?? null, before, thinking], (key, value) => {
    if (key === "cache_control") return undefined;
    // Reihenfolge der Schlüssel zählt nicht, Denkblöcke davor zählen nicht als Inhalt.
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1));
    }
    return value;
  });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

/** Grob, aber an den Rändern streng: Ziffern und seltene Zeichen brauchen viele Token. */
export function countTokens(body: Json): number {
  let tokens = 0;
  JSON.stringify(body, (key, value) => {
    if (key === "source") {
      tokens += 2_400;
      return undefined;
    }
    if (typeof value === "string") {
      const digits = value.match(/[0-9]/g)?.length ?? 0;
      const rare = value.match(/[^\p{Script=Latin}\p{P}\p{N}\p{S}\s]/gu)?.length ?? 0;
      tokens += Math.ceil(digits / 2 + rare * 2 + (value.length - digits - rare) / 4);
    }
    return value;
  });
  return tokens;
}

/** Schlüsselwörter, die strukturierte Ausgaben nicht kennen (docs: structured-outputs/schema-rules). */
const NOT_IN_SCHEMA = [
  "oneOf",
  "not",
  "nullable",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "maxItems",
  "uniqueItems",
  "example",
];

function schemaObjection(schema: Json): string | null {
  const wrong = NOT_IN_SCHEMA.find((key) => key in schema);
  if (wrong) return `output_config.format.schema: ${wrong} is not supported`;
  if ((schema.minItems ?? 0) > 1) return "output_config.format.schema: minItems";
  if (schema.type === "object" && schema.additionalProperties !== false) {
    return "output_config.format.schema: additionalProperties must be false";
  }
  const inner = [...Object.values(schema.properties ?? {}), ...schema.anyOf ?? [], ...schema.allOf ?? []];
  if (schema.items) inner.push(schema.items);
  return inner.map((part) => schemaObjection(part as Json)).find(Boolean) ?? null;
}

function imageObjection({ source }: Json): string | null {
  if (source?.type !== "base64" || source.media_type !== "image/jpeg") return "image: source";
  try {
    return atob(source.data).startsWith("\xff\xd8\xff") ? null : "image: Could not process image";
  } catch {
    return "image: invalid base64 data";
  }
}

const ALLOWED = [
  "model",
  "max_tokens",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "output_config",
  "stream",
  "thinking",
  "metadata",
];

/** Text des 400ers oder null. */
async function objection(body: Json, counting: boolean): Promise<string | null> {
  for (const key of ["temperature", "top_p", "top_k"]) {
    if (key in body) return `${key}: Sampling parameters are not supported.`;
  }
  const unknown = Object.keys(body).find((key) => !ALLOWED.includes(key));
  if (unknown) return `${unknown}: Extra inputs are not permitted`;
  if (!["claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5"].includes(body.model)) {
    return "model: unknown";
  }
  if (counting === "max_tokens" in body) return "max_tokens";
  if (counting && "metadata" in body) return "metadata: Extra inputs are not permitted";
  if (["any", "tool"].includes(body.tool_choice?.type)) {
    return "tool_choice: forced tool use is not supported.";
  }
  if (body.thinking && body.thinking.type !== "adaptive") return "thinking: only adaptive is supported.";
  if (!["low", "medium", "high", "xhigh", "max"].includes(body.output_config?.effort ?? "medium")) {
    return "effort";
  }
  const marks = JSON.stringify(body).match(/"cache_control":/g)?.length ?? 0;
  if (marks > 4) return "A maximum of 4 blocks with cache_control may be provided.";

  const format = body.output_config?.format;
  if (format && format.type !== "json_schema") return "output_config.format.type";
  const wrongSchema = format && schemaObjection(format.schema);
  if (wrongSchema) return wrongSchema;
  for (const { type, name, input_schema, max_uses } of body.tools ?? []) {
    if (type === "web_search_20250305") {
      if (name !== "web_search" || !(max_uses > 0)) return `tools: ${name}`;
      continue;
    }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || input_schema?.type !== "object") return `tools: ${name}`;
  }

  const tools = new Set((body.tools ?? []).map((tool: Json) => tool.name));
  let open: string[] = [];
  for (const [index, { role, content }] of body.messages.entries()) {
    const results = content.filter((block: Json) => block.type === "tool_result")
      .map((block: Json) => block.tool_use_id);
    if (open.sort().join() !== results.sort().join()) {
      return `messages.${index}: tool_use without tool_result`;
    }
    open = content.filter((block: Json) => block.type === "tool_use").map((block: Json) => block.id);
    for (const [at, block] of content.entries()) {
      if (block.type === "text" && block.text === "") return "text content blocks must be non-empty";
      if (block.type === "image") {
        const wrongImage = imageObjection(block);
        if (wrongImage) return wrongImage;
      }
      const id = block.type === "tool_use" ? block.id : block.tool_use_id;
      if (id !== undefined && !/^[a-zA-Z0-9_-]+$/.test(id)) return `messages.${index}: tool id pattern`;
      if (block.type === "tool_use" && !tools.has(block.name)) return "unknown tool";
      if (block.type !== "thinking") continue;
      const before = [...body.messages.slice(0, index), { role, content: content.slice(0, at) }];
      if (block.signature !== await sign(body, before, block.thinking)) {
        return `messages.${index}.content.${at}: Invalid \`signature\` in \`thinking\` block. ` +
          "The block is bound to a different conversation. GEHEIM-verlauf";
      }
    }
  }
  // Nach `pause_turn` endet das Gespräch mit der angefangenen Antwort, sie muss Suchen enthalten.
  const last = body.messages.at(-1);
  const isPaused = tools.has("web_search") &&
    last.content.some((block: Json) => block.type === "server_tool_use");
  return last.role === "user" || isPaused ? null : "prefill is not supported";
}

const event = (name: string, data: Json) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** Zerlegt eine Antwort in Ereignisse, Text und Eingaben in zwei Stücken wie im echten Strom. */
async function* events(body: Json, reply: Extract<Reply, { content?: Block[] }>): AsyncGenerator<string> {
  const { web_search_requests, ...usage } = { ...USAGE, ...reply.usage };
  yield event("message_start", {
    type: "message_start",
    message: {
      id: "msg_nachgestellt",
      type: "message",
      role: "assistant",
      content: [],
      model: body.model,
      stop_reason: null,
      stop_sequence: null,
      usage: { ...usage, output_tokens: 1 },
    },
  });
  yield event("ping", { type: "ping" });
  const done: Json[] = [];
  for (const [index, block] of (reply.content ?? []).entries()) {
    const start = (content_block: Json) =>
      event("content_block_start", { type: "content_block_start", index, content_block });
    const delta = (part: Json) =>
      event("content_block_delta", { type: "content_block_delta", index, delta: part });
    if (block.type === "text") {
      const half = Math.ceil(block.text.length / 2);
      yield start({ type: "text", text: "", citations: null });
      yield delta({ type: "text_delta", text: block.text.slice(0, half) });
      if (reply.then) return;
      yield delta({ type: "text_delta", text: block.text.slice(half) });
      for (const citation of block.citations ?? []) yield delta({ type: "citations_delta", citation });
      done.push(block);
    } else if (block.type === "thinking") {
      const before = [...body.messages, { role: "assistant", content: done }];
      const signature = await sign(body, before, block.thinking);
      yield start({ type: "thinking", thinking: "", signature: "" });
      yield delta({ type: "thinking_delta", thinking: block.thinking });
      yield delta({ type: "signature_delta", signature });
      done.push({ ...block, signature });
    } else if (block.type === "server_tool_use") {
      yield start({ ...block, input: {} });
      yield delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) });
      await new Promise((resolve) => setTimeout(resolve, reply.searchFor ?? 0));
      done.push(block);
    } else if (block.type === "tool_use") {
      const input = JSON.stringify(block.input);
      yield start({ ...block, input: {}, caller: { type: "direct" } });
      yield delta({ type: "input_json_delta", partial_json: input.slice(0, 5) });
      yield delta({ type: "input_json_delta", partial_json: input.slice(5) });
      done.push({ ...block, caller: { type: "direct" } });
    } else {
      yield start(block);
      done.push(block);
    }
    yield event("content_block_stop", { type: "content_block_stop", index });
  }
  yield event("message_delta", {
    type: "message_delta",
    delta: { stop_reason: reply.stop ?? "end_turn", stop_sequence: null },
    usage: {
      ...usage,
      ...reply.finalUsage,
      server_tool_use: web_search_requests === undefined
        ? null
        : { web_search_requests, web_fetch_requests: 0 },
    },
  });
  if (!reply.withoutStop) yield event("message_stop", { type: "message_stop" });
}

export class FakeAnthropic {
  /** Antworten der Reihe nach. Ist die Liste leer, kommt „Gut.“. */
  replies: Reply[] = [];
  /** Status für POST /v1/user_profiles. */
  profileStatus = 200;
  /** Status für DELETE /v1/user_profiles/…. */
  deleteStatus = 200;
  /** Profile dieser Organisation. Jede andere Kennung ergibt 400. */
  readonly profiles = new Set<string>();
  /** Antwort auf count_tokens statt der gezählten Zahl. */
  countReply: { status: number; type: string } | "silent" | null = null;
  readonly received: Received[] = [];
  #server?: Deno.HttpServer;
  #release: (() => void)[] = [];

  /** `false`: ohne Netz. Der Test reicht die Anfragen selbst an `handle` weiter. */
  constructor(listens = true) {
    if (!listens) return;
    this.#server = Deno.serve({ hostname: "0.0.0.0", port: PORT, onListen() {} }, (req) => this.handle(req));
  }

  to(path: string): Received[] {
    return this.received.filter((request) => request.path === path);
  }
  get calls(): Received[] {
    return this.to("/v1/messages");
  }
  get counts(): Received[] {
    return this.to("/v1/messages/count_tokens");
  }

  async stop(): Promise<void> {
    this.#release.forEach((release) => release());
    await this.#server?.shutdown();
  }

  #newProfile(): string {
    const id = `uprof_nachgestellt${this.profiles.size + 1}`;
    this.profiles.add(id);
    return id;
  }

  async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = req.method === "POST" ? await req.json() : null;
    const received: Received = { method: req.method, path, headers: req.headers, body, aborted: false };
    this.received.push(received);

    const headers = { "request-id": `req_nachgestellt${this.received.length}` };
    const error = (status: number, type: string, message: string, error_code?: string) =>
      Response.json({
        type: "error",
        error: { type, message, ...(error_code && { details: { error_code } }) },
      }, {
        status,
        headers,
      });
    if (req.headers.get("authorization") !== "Bearer GEHEIM-api-schluessel") {
      return error(401, "authentication_error", "GEHEIM-schluessel falsch");
    }
    if (req.headers.get("anthropic-version") !== "2026-10-21") {
      return error(400, "invalid_request_error", "version");
    }

    if (path === "/v1/user_profiles") {
      if (this.profileStatus !== 200) return error(this.profileStatus, "api_error", "GEHEIM-profil");
      return Response.json({ type: "user_profile", id: this.#newProfile() }, { headers });
    }
    const asked = path.match(/^\/v1\/user_profiles\/(.+)$/)?.[1];
    if (asked) {
      if (req.method === "DELETE" && this.deleteStatus !== 200) {
        return error(this.deleteStatus, "api_error", "GEHEIM-profil");
      }
      if (!this.profiles.has(asked)) return error(404, "not_found_error", "GEHEIM-profil");
      if (req.method === "DELETE") {
        this.profiles.delete(asked);
        return Response.json({ type: "user_profile_deleted", id: asked }, { headers });
      }
      return Response.json({ type: "user_profile", id: asked }, { headers });
    }
    const counting = path === "/v1/messages/count_tokens";
    if (!counting && path !== "/v1/messages") return error(404, "not_found_error", path);
    const wrong = await objection(body, counting);
    if (wrong) return error(400, "invalid_request_error", wrong);
    const profile = req.headers.get("anthropic-user-profile-id");
    if (profile !== null && !this.profiles.has(profile)) {
      return error(400, "invalid_request_error", "GEHEIM-profil unbekannt");
    }
    const waiting = new Promise<void>((resolve) => this.#release.push(resolve));
    const refused = counting ? this.countReply : null;
    if (refused === "silent") {
      await waiting;
      return new Response();
    }
    if (refused) return error(refused.status, refused.type, "GEHEIM-zaehlen");
    if (counting) return Response.json({ input_tokens: countTokens(body) }, { headers });
    if (body.stream !== true) return error(400, "invalid_request_error", "stream");

    const reply = this.replies.shift() ?? { content: [{ type: "text", text: "Gut." }] };
    if (reply === "silent") {
      await waiting;
      return new Response();
    }
    if (reply !== "pings" && "status" in reply) {
      return error(reply.status, reply.type, reply.message, reply.error_code);
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (text: string) => received.aborted || controller.enqueue(encoder.encode(text));
        if (reply !== "pings" && "raw" in reply) send(reply.raw);
        else {
          if (reply !== "pings" && reply.startAfter) {
            const alive = setInterval(() => send(event("ping", { type: "ping" })), 100);
            await new Promise((resolve) => setTimeout(resolve, reply.startAfter));
            clearInterval(alive);
          }
          if (reply !== "pings") { for await (const text of events(body, reply)) send(text); }
          const then = reply === "pings" ? "hang" : reply.then;
          if (then === "break") return controller.error(new Error("abgerissen"));
          if (then === "hang") {
            // Wie das Original: Bei langem Nachdenken kommen weiter Lebenszeichen.
            const alive = setInterval(() => send(event("ping", { type: "ping" })), 200);
            await waiting;
            clearInterval(alive);
          } else if (typeof then === "object") {
            const { error: type, message } = then;
            send(event("error", { type: "error", error: { type, message } }));
          }
        }
        if (!received.aborted) controller.close();
      },
      cancel: () => {
        received.aborted = true;
      },
    });
    return new Response(stream, { headers: { ...headers, "content-type": "text/event-stream" } });
  }
}
