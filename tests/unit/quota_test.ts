import { assertEquals, assertRejects } from "@std/assert";
import type { Admin } from "../../supabase/functions/_shared/db.ts";
import { ApiError } from "../../supabase/functions/_shared/http.ts";
import { beginRequest, finishRequest, usageAfterAbort } from "../../supabase/functions/_shared/quota.ts";

/** Zählt nur, was bei der Datenbank ankäme. */
function fakeAdmin(): { admin: Admin; calls: string[] } {
  const calls: string[] = [];
  const rpc = (name: string) => {
    calls.push(name);
    return Promise.resolve({ data: { ok: true, id: "x" }, error: null });
  };
  return { admin: { rpc } as unknown as Admin, calls };
}

Deno.test("Unbrauchbare Fotozahl: invalid_request, ohne die Datenbank zu fragen", async () => {
  const { admin, calls } = fakeAdmin();
  for (const images of [-1, 1.5, NaN, Infinity, 2 ** 31, null as unknown as number]) {
    const error = await assertRejects(
      () => beginRequest(admin, "user", "chat", "claude-sonnet-5-6", images),
      ApiError,
    );
    assertEquals(error.code, "invalid_request", String(images));
  }
  assertEquals(calls, []);
  assertEquals(await beginRequest(admin, "user", "meal", "claude-sonnet-5-6", 1), "x");
});

Deno.test("Abbruch: Höchstlänge der Ausgabe, ohne gemeldete Eingabe kein Abschluss", async () => {
  const reported = { input: 5, cache_write: 6, cache_read: 7 };
  assertEquals(usageAfterAbort(reported, 6000), { ...reported, output: 6000, searches: 0 });
  assertEquals(usageAfterAbort(null, 6000), null);

  const { admin, calls } = fakeAdmin();
  await finishRequest(admin, "x", null);
  assertEquals(calls, []);
  await finishRequest(admin, "x", usageAfterAbort(reported, 6000));
  assertEquals(calls, ["finish_request"]);
});
