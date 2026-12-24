import { assertEquals } from "@std/assert";
import { ApiError } from "../../supabase/functions/_shared/http.ts";
import { handle } from "../../supabase/functions/_shared/serve.ts";
import { log } from "../../supabase/functions/_shared/log.ts";

async function captured(fn: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

Deno.test("Kennung wird gekürzt, unbekannte Felder fallen weg", async () => {
  const fields = { user: "12345678-aaaa-bbbb-cccc-000000000000", text: "GEHEIM-1" };
  assertEquals(await captured(() => log("request", fields)), ['{"event":"request","user":"12345678"}']);
});

Deno.test("Ein unerwarteter Fehler wird zu internal, sein Text steht nirgends", async () => {
  let body = "";
  const lines = await captured(async () => {
    const response = await handle(() => Promise.reject(new Error("GEHEIM-2")))(
      new Request("http://x/GEHEIM-3"),
    );
    assertEquals(response.status, 500);
    body = await response.text();
  });
  assertEquals(body, '{"type":"error","code":"internal"}');
  assertEquals(lines.length, 1);
  assertEquals(lines[0]!.includes("GEHEIM"), false);
});

Deno.test("Ablehnung mit Zeitpunkt behält Status und resets_at", async () => {
  let response: Response | undefined;
  await captured(async () => {
    const route = () => Promise.reject(new ApiError("quota_used", { resets_at: "2026-12-27T23:00:00Z" }));
    response = await handle(route)(new Request("http://x/"));
  });
  assertEquals(response!.status, 429);
  assertEquals(await response!.json(), {
    type: "error",
    code: "quota_used",
    resets_at: "2026-12-27T23:00:00Z",
  });
});

Deno.test("Fehlerart und Kennung von Anthropic nur in bekannter Form", async () => {
  const lines = await captured(() => {
    log("anthropic_error", {
      status: 529,
      error_type: "overloaded_error",
      request_id: "req_018EeWyXxfu5pfWk",
    });
    log("anthropic_error", { error_type: "GEHEIM-art", request_id: "req_GEHEIM-4 5" });
    log("anthropic_error", { error_type: null, request_id: null });
  });
  assertEquals(lines, [
    '{"event":"anthropic_error","status":529,"error_type":"overloaded_error","request_id":"req_018EeWyXxfu5pfWk"}',
    '{"event":"anthropic_error","error_type":"other"}',
    '{"event":"anthropic_error","error_type":"other"}',
  ]);
});
