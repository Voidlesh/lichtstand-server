// Ruft Claude auf und reicht den Strom durch. Gebucht wird in jedem Fall, auch bei Fehler, Abbruch und Zeitgrenze.
import type Anthropic from "@anthropic-ai/sdk";
import { Stream } from "@anthropic-ai/sdk/core/streaming";
import {
  anthropicClient,
  fromAnthropic,
  isUnexplained400,
  streamError,
  wasRefusedByApi,
} from "../_shared/anthropic.ts";
import { inBackground } from "../_shared/background.ts";
import type { Admin } from "../_shared/db.ts";
import { ApiError, errorBody } from "../_shared/http.ts";
import { type AnswerEnd, errorType, log } from "../_shared/log.ts";
import { type Attribution, forgetUnknownProfile } from "../_shared/profile.ts";
import { accountState, finishRequest } from "../_shared/quota.ts";
import { Call, total } from "./bill.ts";
import type { Question } from "./question.ts";
import { messageOf, NOTHING_FOUND, pointsToHelp, type Research, researchOf } from "./research.ts";
import { type CallParams, callParams, LIMITS, MAX_SEARCHES } from "./params.ts";

/** Supabase beendet den Worker im kostenlosen Tarif nach 150 s, vorher muss gebucht sein. Kürzer nur im Test. */
const TIME_LIMIT_MS = Number(Deno.env.get("AI_TIME_LIMIT_MS") ?? 130_000);

/** So lange wartet der Server nach dem Auflegen auf die ersten Zahlen, um genau statt mit der Reservierung zu buchen. */
const HANG_UP_WAIT_MS = 5_000;

/** Während Claude sucht, kommt von dort lange nichts. */
const PING_MS = 10_000;

interface Job {
  admin: Admin;
  userId: string;
  requestId: string;
  attribution: Attribution;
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
  #params: CallParams;
  readonly #calls: Call[] = [];
  readonly #stop = new AbortController();
  readonly #start = performance.now();
  readonly #timer: ReturnType<typeof setTimeout>;
  #hangUpTimer: ReturnType<typeof setTimeout> | undefined;
  #timedOut = false;
  #hungUp = false;
  #anthropicId: string | null = null;
  /** Was Claude in dieser Recherche selbst geschrieben hat, über alle Aufrufe. */
  #written = "";

  constructor(readonly job: Job) {
    this.#params = callParams(job.question, job.attribution);
    this.#timer = setTimeout(() => {
      this.#timedOut = true;
      this.#stop.abort();
    }, TIME_LIMIT_MS);
  }

  /**
   * Eine Recherche läuft zu Ende, auch wenn niemand mehr zuhört: Nur dann steht fest, wie viel sie gelesen hat, und
   * gebucht wird das statt der ganzen Reservierung. Einen weiteren Aufruf gibt es danach nicht.
   */
  hangUp(): void {
    this.#hungUp = true;
    if (this.#isResearch) return;
    if (this.#calls.at(-1)?.hasInput) this.#stop.abort();
    else this.#hangUpTimer = setTimeout(() => this.#stop.abort(), HANG_UP_WAIT_MS);
  }

  get #isResearch(): boolean {
    return this.job.question.kind === "research";
  }

  asError(caught: unknown): ApiError {
    if (this.#timedOut) return new ApiError("timeout");
    const error = fromAnthropic(caught, this.job.question.revision);
    // Eine Recherche hat keinen Verlauf, den die App erneuern könnte.
    return this.#isResearch && error.code === "revision_changed" ? new ApiError("unavailable") : error;
  }

  /** Zählen ist kostenlos, aber langsam: nur wenn die Länge allein es nicht ausschließt. */
  async checkLength(): Promise<void> {
    const { kind, textBytes } = this.job.question;
    const { countFromBytes, maxInput } = LIMITS[kind];
    if (textBytes < countFromBytes) return;
    const { input_tokens } = await this.#withProfile(({ max_tokens: _, metadata: __, ...params }) =>
      this.#client.messages.countTokens(params, { signal: this.#stop.signal })
    );
    if (input_tokens > maxInput) throw new ApiError("conversation_too_long");
  }

  /** Kommt mit den Kopfzeilen zurück, der Strom ist dann noch ungelesen. */
  call(): Promise<Response> {
    return this.#withProfile(async (params) => {
      // Vermerkt wird nur, was wirklich gesendet wird.
      if (this.#hungUp || this.#stop.signal.aborted) throw new ApiError("unavailable");
      const call = new Call(params.max_tokens, this.#isResearch ? MAX_SEARCHES : 0);
      this.#calls.push(call);
      try {
        const response = await this.#client.messages
          .create({ ...params, stream: true }, { signal: this.#stop.signal }).asResponse();
        this.#anthropicId = response.headers.get("request-id");
        return response;
      } catch (caught) {
        if (wasRefusedByApi(caught)) call.refused();
        throw caught;
      }
    });
  }

  /** Kennt Anthropic das Profil nicht mehr, geht es einmal ohne weiter. */
  async #withProfile<T>(request: (params: CallParams) => Promise<T>): Promise<T> {
    const { user_profile_id: profile, ...withoutProfile } = this.#params;
    try {
      return await request(this.#params);
    } catch (caught) {
      const { admin, userId } = this.job;
      if (!profile || !isUnexplained400(caught)) throw caught;
      if (!await forgetUnknownProfile(admin, userId, profile, this.#stop.signal)) throw caught;
    }
    this.#params = withoutProfile;
    return request(withoutProfile);
  }

  async book(): Promise<void> {
    clearTimeout(this.#timer);
    clearTimeout(this.#hangUpTimer);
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
    let research: Research | undefined;
    const ping = () => write(": ping\n\n");
    write(": start\n\n");
    try {
      if (kind === "chat") end = await this.#relay(first, send);
      else if (kind === "research") research = await this.#research(first, ping);
      else end = await this.#whole(first, send, ping);
    } catch (caught) {
      error = this.asError(caught);
    }
    // Der Hinweis auf Hilfe geht jedem Fehler vor. Im Protokoll steht trotzdem der Fehler.
    if (pointsToHelp(this.#written)) research = { ...(research ?? NOTHING_FOUND), needs_help: true };
    if (this.#hungUp) [end, error] = ["hung_up", undefined];

    await this.book();
    log("answer", {
      kind,
      code: error?.code ?? end,
      ms: Math.round(performance.now() - this.#start),
      request_id: this.#anthropicId,
      user: this.job.userId,
    });
    const last = error && !research ? errorBody(error) : {
      type: "done",
      ...(research ? { answer: research } : { revision }),
      ...await this.#quota(),
    };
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
      if (event === "message_start") {
        call.started(JSON.parse(data).message.usage);
        if (this.#hungUp && !this.#isResearch) this.#stop.abort();
      }
      if (event === "content_block_start") {
        if (JSON.parse(data).content_block.type === "web_search_tool_result") call.searched();
      }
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
  async #whole(first: Response, send: (event: Event) => void, ping: () => void): Promise<AnswerEnd> {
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

  /** Sammelt alles und gibt nur das Ergebnis heraus. Macht Claude eine Pause, geht es einmal weiter. */
  async #research(first: Response, ping: () => void): Promise<Research> {
    const { messages } = this.#params;
    const content: Anthropic.ContentBlock[] = [];
    ping();
    const alive = setInterval(ping, PING_MS);
    try {
      for (const next of [() => Promise.resolve(first), () => this.call()]) {
        const events: string[] = [];
        const end = await this.#relay(await next(), ({ event, data }) => {
          events.push(data);
          // Ohne Trenner würde aus „Schritt 1.“ und „112 wählen“ die Zahl 1.112.
          if (event === "content_block_start") this.#written += "\n";
          if (event !== "content_block_delta") return;
          const { delta } = JSON.parse(data) as Anthropic.RawContentBlockDeltaEvent;
          if (delta.type === "text_delta") this.#written += delta.text;
        });
        if (end === "refusal") throw new ApiError("refused");
        // Das letzte Wort ist ganz: „112 g“ am Ende ist eine Menge und kein Anfang von „112 gleich“.
        if (end === "complete") this.#written += "\n";
        content.push(...(await messageOf(events)).content);
        const form = this.job.question.contract.aktionen.research!.answer;
        if (end !== "pause_turn") return researchOf(content, end === "complete", form);
        this.#params = { ...this.#params, messages: [...messages, { role: "assistant", content }] };
      }
    } finally {
      clearInterval(alive);
    }
    throw new ApiError("unavailable");
  }
}

function answerEnd(reason: string | null): AnswerEnd {
  const known = ["refusal", "max_tokens", "schema_enforcement_failed", "pause_turn"] as const;
  return known.find((one) => one === reason) ?? "complete";
}
