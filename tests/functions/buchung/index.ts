// Nur für Tests, wird nie veröffentlicht: bucht wie später `ai`, ruft aber keine KI auf.
// Liegt in der CI unter supabase/functions/buchung, daher die Pfade.
import { requireApp } from "../_shared/auth.ts";
import { beginRequest, finishRequest, type Usage, usageAfterAbort } from "../_shared/quota.ts";
import { handle } from "../_shared/serve.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

interface Probe {
  /** "stream" bucht am Ende, "dead" beendet sich ohne zu buchen wie ein gestorbener Worker. */
  mode: "stream" | "dead";
  hold_ms: number;
  usage: Usage;
  max_output: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  fetch: handle(async (req) => {
    const { userId, admin } = await requireApp(req);
    const probe = await req.json() as Probe;
    const id = await beginRequest(admin, userId, "chat", "claude-sonnet-5-6", 0);
    if (probe.mode === "dead") return Response.json({ id });

    const encoder = new TextEncoder();
    let hungUp = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const run = async () => {
          const end = Date.now() + probe.hold_ms;
          while (Date.now() < end && !hungUp) {
            controller.enqueue(encoder.encode(`: ${id}\n\n`));
            await sleep(50);
          }
          await finishRequest(
            admin,
            id,
            hungUp ? usageAfterAbort(probe.usage, probe.max_output) : probe.usage,
          );
          if (!hungUp) controller.close();
        };
        EdgeRuntime.waitUntil(run());
      },
      cancel() {
        hungUp = true;
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }),
};
