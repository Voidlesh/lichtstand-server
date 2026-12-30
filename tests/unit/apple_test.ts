// Widerruf bei Apple ohne Netz: `fetch` geht an das nachgestellte Apple.
import { assert, assertEquals } from "@std/assert";
import { revokeApple } from "../../supabase/functions/account/apple.ts";
import { BUNDLE_ID, FakeApple, KEY_ID, newSub, TEAM_ID } from "../nachgestellt/apple.ts";
import { captured } from "./_protokoll.ts";

const LOGGED = ['{"event":"apple_not_revoked"}'];

async function newKey(): Promise<string> {
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const { privateKey } = await crypto.subtle.generateKey(curve, true, ["sign", "verify"]);
  return new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)).toBase64();
}

async function withApple(
  fn: (apple: FakeApple, key: string) => Promise<void>,
  change: Record<string, string | undefined> = {},
): Promise<void> {
  const key = await newKey();
  const apple = new FakeApple(key);
  const env = {
    APPLE_CLIENT_ID: BUNDLE_ID,
    APPLE_TEAM_ID: TEAM_ID,
    APPLE_KEY_ID: KEY_ID,
    APPLE_PRIVATE_KEY: key,
    ...change,
  };
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => apple.handle(new Request(input, init));
  for (const [name, value] of Object.entries(env)) if (value !== undefined) Deno.env.set(name, value);
  try {
    await fn(apple, key);
  } finally {
    globalThis.fetch = original;
    for (const name of Object.keys(env)) Deno.env.delete(name);
  }
}

Deno.test("Apple: Der Code wird getauscht und genau dieses Token widerrufen", () =>
  withApple(async (apple) => {
    const sub = newSub();
    const lines = await captured(async () => assertEquals(await revokeApple(apple.code(sub), [sub]), true));
    assertEquals(lines, []);
    assertEquals(apple.received.map(({ path }) => path), ["/auth/token", "/auth/revoke"]);
    assertEquals(apple.revoked, [apple.received[1]!.form.token]);
    assertEquals(apple.received[1]!.form.token_type_hint, "refresh_token");
    assert(!("redirect_uri" in apple.received[0]!.form), "Nur für Anmeldungen im Browser");
  }));

Deno.test("Apple: Der Schlüssel geht auch als ganze .p8-Datei, mit echten und mit geschriebenen Umbrüchen", () =>
  withApple(async (apple, key) => {
    const sub = newSub();
    const lines = [
      "-----BEGIN PRIVATE",
      " KEY-----\n",
      key.replace(/.{64}/g, "$&\n"),
      "\n-----END PRIVATE KEY-----\n",
    ];
    const file = lines.join("");
    for (const value of [file, file.replaceAll("\n", "\\n")]) {
      Deno.env.set("APPLE_PRIVATE_KEY", value);
      assertEquals(await revokeApple(apple.code(sub), [sub]), true);
    }
  }));

Deno.test("Apple: Fehlt etwas, heißt es nie „widerrufen“, und Apple wird nicht gefragt", async () => {
  const sub = newSub();
  for (const name of ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]) {
    await withApple(async (apple) => {
      const lines = await captured(async () =>
        assertEquals(await revokeApple(apple.code(sub), [sub]), false, name)
      );
      assertEquals(lines, LOGGED);
      assertEquals(apple.received, []);
    }, { [name]: undefined });
  }
  await withApple(async (apple) => {
    assertEquals(await captured(async () => assertEquals(await revokeApple(null, [sub]), false)), LOGGED);
    assertEquals(apple.received, []);
  });
  await withApple(async (apple) => {
    assertEquals(await revokeApple(apple.code(sub), [sub]), false);
  }, { APPLE_PRIVATE_KEY: "kein-schluessel" });
});

Deno.test("Apple: Der Code eines anderen Apple-Kontos widerruft nichts", () =>
  withApple(async (apple) => {
    const [own, other] = [newSub(), newSub()];
    const lines = await captured(async () =>
      assertEquals(await revokeApple(apple.code(other), [own]), false)
    );
    assertEquals(lines, LOGGED);
    assertEquals(apple.received.map(({ path }) => path), ["/auth/token"]);
    assertEquals(
      await revokeApple(apple.code(own), [own, other]),
      false,
      "Zwei Apple-Konten, nur eines widerrufen",
    );
  }));

Deno.test("Apple: Kommt beim Tausch kein Token zum Widerrufen, ist nichts widerrufen", () =>
  withApple(async (apple) => {
    const sub = newSub();
    for (const refresh_token of [undefined, null, "", 5]) {
      apple.received.length = 0;
      apple.exchangeFields = { refresh_token };
      const lines = await captured(async () =>
        assertEquals(await revokeApple(apple.code(sub), [sub]), false, String(refresh_token))
      );
      assertEquals(lines, LOGGED);
      assertEquals(apple.received.map(({ path }) => path), ["/auth/token"]);
    }
  }));

Deno.test("Apple: Abgelehnt oder gestört ist nie „widerrufen“, das Protokoll nennt nichts davon", () =>
  withApple(async (apple) => {
    const sub = newSub();
    const attempt = async (code: string) => {
      const lines = await captured(async () => assertEquals(await revokeApple(code, [sub]), false));
      assertEquals(lines, LOGGED);
    };
    await attempt("GEHEIM-unbekannt");
    const used = apple.code(sub);
    assertEquals(await revokeApple(used, [sub]), true);
    await attempt(used);
    for (const path of ["/auth/token", "/auth/revoke"]) {
      for (const status of [400, 500]) {
        apple.broken = { path, status };
        await attempt(apple.code(sub));
      }
    }
    globalThis.fetch = () => Promise.reject(new Error("GEHEIM-netz"));
    await attempt(apple.code(sub));
  }));
