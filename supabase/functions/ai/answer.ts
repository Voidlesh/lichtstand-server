// Ruft Claude auf und reicht den Strom durch. Gebucht wird in jedem Fall, auch bei Fehler, Abbruch und Zeitgrenze.
import type Anthropic from "@anthropic-ai/sdk";
import { Stream } from "@anthropic-ai/sdk/core/streaming";
import { anthropicClient, fromAnthropic, streamError, wasRefusedByApi } from "../_shared/anthropic.ts";
import { inBackground } from "../_shared/background.ts";
import type { Admin } from "../_shared/db.ts";
import { ApiError, errorBody } from "../_shared/http.ts";
import { type AnswerEnd, errorType, log } from "../_shared/log.ts";
import { accountState, finishRequest } from "../_shared/quota.ts";
import { Call, total } from "./bill.ts";
import type { Question } from "./question.ts";
import { type CallParams, callParams, LIMITS } from "./params.ts";

/** Supabase beendet den Worker im kostenlosen Tarif nach 150 s, vorher muss gebucht sein. Kürzer nur im Test. */
const TIME_LIMIT_MS = Number(Deno.env.get("AI_TIME_LIMIT_MS") ?? 130_000);

interface Job {
  admin: Admin;
  userId: string;
  requestId: string;
  profile: string | null;
  question: Question;
}

interface Event {
  event: string;
  data: string;
}

/** Fehler vor dem ersten Zeichen kommen mit passendem Status, spätere als letztes Ereignis im Strom. */
export async function answer(job: Job): Promise<Response> {
  const running = new Running(job);
  let first: Response;
  try {
    await running.checkLength();
    first = await running.call();
  } catch (caught) {
    const error = running.asError(caught);
    inBackground(running.book());
    throw error;
  }
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => inBackground(running.stream(first, controller)),
    cancel: () => running.hangUp(),
  });
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  });
}

class Running {
  readonly #client = anthropicClient();
  readonly #params: CallParams;
  readonly #calls: Call[] = [];
  readonly #stop = new AbortController();
  readonly #start = performance.now();
  readonly #timer: ReturnType<typeof setTimeout>;
  #timedOut = false;
  #hungUp = false;
  #anthropicId: string | null = null;

  constructor(readonly job: Job) {
    this.#params = callParams(job.question, job.profile);
    this.#timer = setTimeout(() => {
      this.#timedOut = true;
      this.#stop.abort();
    }, TIME_LIMIT_MS);
  }

  hangUp(): void {
    this.#hungUp = true;
    this.#stop.abort();
  }

  asError(caught: unknown): ApiError {
    if (this.#timedOut) return new ApiError("timeout");
    return fromAnthropic(caught, this.job.question.revision);
  }

  /** Zählen ist kostenlos, aber langsam: nur wenn die Länge allein es nicht ausschließt. */
  async checkLength(): Promise<void> {
    const { kind, textBytes } = this.job.question;
    const { countFromBytes, maxInput } = LIMITS[kind];
    if (textBytes < countFromBytes) return;
    const { max_tokens: _, ...params } = this.#params;
    const { input_tokens } = await this.#client.messages.countTokens(params, { signal: this.#stop.signal });
    if (input_tokens > maxInput) throw new ApiError("conversation_too_long");
  }

  /** Kommt mit den Kopfzeilen zurück, der Strom ist dann noch ungelesen. */
  async call(): Promise<Response> {
    const call = new Call(this.#params.max_tokens);
    this.#calls.push(call);
    try {
      const response = await this.#client.messages
        .create({ ...this.#params, stream: true }, { signal: this.#stop.signal }).asResponse();
      this.#anthropicId = response.headers.get("request-id");
      return response;
    } catch (caught) {
      if (wasRefusedByApi(caught)) call.refused();
      throw caught;
    }
  }

  async book(): Promise<void> {
    clearTimeout(this.#timer);
    await finishRequest(this.job.admin, this.job.requestId, total(this.#calls));
  }

  async stream(first: Response, controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    const encoder = new TextEncoder();
    const write = (text: string) => {
      if (!this.#hungUp) controller.enqueue(encoder.encode(text));
    };
    const send = ({ event, data }: Event) => write(`event: ${event}\ndata: ${data}\n\n`);
    const { kind, revision } = this.job.question;

    let end: AnswerEnd = "complete";
    let error: ApiError | undefined;
    write(": start\n\n");
    try {
      end = kind === "meal"
        ? await this.#meal(first, send, () => write(": ping\n\n"))
        : await this.#relay(first, send);
    } catch (caught) {
      if (this.#hungUp) end = "hung_up";
      else error = this.asError(caught);
    }

    await this.book();
    log("answer", {
      kind,
      code: error?.code ?? end,
      ms: Math.round(performance.now() - this.#start),
      request_id: this.#anthropicId,
      user: this.job.userId,
    });
    const last = error ? errorBody(error) : { type: "done", revision, ...await this.#quota() };
    send({ event: "lichtstand", data: JSON.stringify(last) });
    if (!this.#hungUp) controller.close();
  }

  /** Erst nach dem Buchen, sonst fehlt diese Anfrage. Scheitert das Lesen, ist die Antwort trotzdem gültig. */
  async #quota() {
    const state = await accountState(this.job.admin, this.job.userId).catch(() => null);
    return state && { quota: state.quota };
  }

  /** Reicht jedes Ereignis unverändert weiter und liest nur Verbrauch und Ende mit. */
  async #relay(response: Response, send: (event: Event) => void): Promise<AnswerEnd> {
    const call = this.#calls.at(-1)!;
    let end: AnswerEnd = "complete";
    let complete = false;
    for await (const { event, data } of Stream.rawEvents(response, this.#stop)) {
      if (event === null) continue;
      if (event === "error") {
        const error = streamError(data, response.headers);
        const type = errorType(error.type);
        send({ event, data: JSON.stringify({ type: "error", error: { type, message: type } }) });
        throw error;
      }
      if (event === "message_start") call.started(JSON.parse(data).message.usage);
      if (event === "message_delta") {
        const { delta, usage } = JSON.parse(data) as Anthropic.RawMessageDeltaEvent;
        call.ended(usage);
        end = answerEnd(delta.stop_reason);
      }
      if (event === "message_stop") complete = true;
      send({ event, data });
    }
    // Reißt die Verbindung ab, endet der Strom ohne Fehler.
    if (!complete) throw new ApiError("unavailable");
    return end;
  }

  /**
   * Hält die Antwort zurück, bis feststeht, dass sie zum Schema passt. Sonst wird einmal still wiederholt.
   * Beide Aufrufe zusammen passen in die Reservierung.
   */
  async #meal(first: Response, send: (event: Event) => void, ping: () => void): Promise<AnswerEnd> {
    for (const next of [() => Promise.resolve(first), () => this.call()]) {
      const events: Event[] = [];
      const end = await this.#relay(await next(), (event) => {
        if (event.event === "ping") ping();
        else events.push(event);
      });
      if (end === "schema_enforcement_failed") continue;
      events.forEach(send);
      return end;
    }
    throw new ApiError("unavailable");
  }
}

function answerEnd(reason: string | null): AnswerEnd {
  return reason === "refusal" || reason === "max_tokens" || reason === "schema_enforcement_failed"
    ? reason
    : "complete";
}
