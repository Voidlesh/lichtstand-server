// deno-lint-ignore-file no-explicit-any
// Spielt die Schnittstelle von Anthropic: lehnt ab wie das Original und antwortet mit vorgegebenen Strömen.
// Grundlage: platform.claude.com/docs (Fassung 2026-10-21), Stand 24.12.2026.

type Json = Record<string, any>;

export interface Usage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
}

export const USAGE: Usage = {
  input_tokens: 2_100,
  cache_creation_input_tokens: 1_000,
  cache_read_input_tokens: 5_000,
  output_tokens: 88,
};

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: Json };

export type Reply =
  | {
    content?: Block[];
    stop?: string;
    usage?: Partial<Usage>;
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
  if (!["claude-sonnet-5-6", "claude-opus-5-6"].includes(body.model)) return "model: unknown";
  if (counting === "max_tokens" in body) return "max_tokens";
  if (["any", "tool"].includes(body.tool_choice?.type)) {
    return "tool_choice: forced tool use is not supported.";
  }
  if (body.thinking && body.thinking.type !== "adaptive") return "thinking: only adaptive is supported.";
  if (!["low", "medium", "high", "xhigh", "max"].includes(body.output_config?.effort ?? "medium")) {
    return "effort";
  }
  const marks = JSON.stringify(body).match(/"cache_control":/g)?.length ?? 0;
  if (marks > 4) return "A maximum of 4 blocks with cache_control may be provided.";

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
      if (block.type === "tool_use" && !tools.has(block.name)) return "unknown tool";
      if (block.type !== "thinking") continue;
      const before = [...body.messages.slice(0, index), { role, content: content.slice(0, at) }];
      if (block.signature !== await sign(body, before, block.thinking)) {
        return `messages.${index}.content.${at}: Invalid \`signature\` in \`thinking\` block. ` +
          "The block is bound to a different conversation. GEHEIM-verlauf";
      }
    }
  }
  return body.messages.at(-1).role === "user" ? null : "prefill is not supported";
}

const event = (name: string, data: Json) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** Zerlegt eine Antwort in Ereignisse, Text und Eingaben in zwei Stücken wie im echten Strom. */
async function* events(body: Json, reply: Extract<Reply, { content?: Block[] }>): AsyncGenerator<string> {
  const usage = { ...USAGE, ...reply.usage };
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
      yield start({ type: "text", text: "" });
      yield delta({ type: "text_delta", text: block.text.slice(0, half) });
      if (reply.then) return;
      yield delta({ type: "text_delta", text: block.text.slice(half) });
      done.push(block);
    } else if (block.type === "thinking") {
      const before = [...body.messages, { role: "assistant", content: done }];
      const signature = await sign(body, before, block.thinking);
      yield start({ type: "thinking", thinking: "", signature: "" });
      yield delta({ type: "thinking_delta", thinking: block.thinking });
      yield delta({ type: "signature_delta", signature });
      done.push({ ...block, signature });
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
    usage: { output_tokens: usage.output_tokens },
  });
  yield event("message_stop", { type: "message_stop" });
}

export class FakeAnthropic {
  /** Antworten der Reihe nach. Ist die Liste leer, kommt „Gut.“. */
  replies: Reply[] = [];
  /** Status für POST /v1/user_profiles. */
  profileStatus = 200;
  readonly received: Received[] = [];
  #server = Deno.serve({ hostname: "0.0.0.0", port: PORT, onListen() {} }, (req) => this.#handle(req));
  #profiles = 0;
  #release: (() => void)[] = [];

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
    await this.#server.shutdown();
  }

  async #handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const body = await req.json();
    const received: Received = { path, headers: req.headers, body, aborted: false };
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
      return Response.json({ type: "user_profile", id: `uprof_nachgestellt${++this.#profiles}` }, {
        headers,
      });
    }
    const counting = path === "/v1/messages/count_tokens";
    if (!counting && path !== "/v1/messages") return error(404, "not_found_error", path);
    const wrong = await objection(body, counting);
    if (wrong) return error(400, "invalid_request_error", wrong);
    if (counting) return Response.json({ input_tokens: countTokens(body) }, { headers });
    if (body.stream !== true) return error(400, "invalid_request_error", "stream");

    const reply = this.replies.shift() ?? { content: [{ type: "text", text: "Gut." }] };
    const waiting = new Promise<void>((resolve) => this.#release.push(resolve));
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
