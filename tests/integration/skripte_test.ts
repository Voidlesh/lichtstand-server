// Die Skripte des Betreibers, so aufgerufen wie von Hand.
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import {
  API,
  begin,
  newAccount,
  newSession,
  noteSecrets,
  PUBLISHABLE,
  SECRET,
  setSwitch,
  signup,
  sql,
  test,
  until,
  userCount,
} from "./_hilfe.ts";

async function script(name: string, ...args: string[]): Promise<{ code: number; text: string }> {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    // Ohne `--quiet` stünden beim ersten Start Zeilen über Downloads hinter dem Code.
    args: ["run", "--quiet", "--allow-env", "--allow-net", `scripts/${name}.ts`, ...args],
    env: { SUPABASE_URL: API, SUPABASE_SECRET_KEY: SECRET },
  }).output();
  const text = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr);
  assert(!text.includes(SECRET), `${name} gibt den Schlüssel aus`);
  return { code, text };
}

test("einladung.ts: Code funktioniert, gespeichert ist nur der Hash", async () => {
  const { code, text } = await script("einladung", "alle", "2", "3");
  assertEquals(code, 0, text);
  const invite = text.trim().split("\n").at(-1)!;
  assertMatch(invite, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  await noteSecrets(invite, invite.replace("-", ""));
  const [row] = await sql`select uses_left, round(extract(epoch from expires_at - now()) / 86400) as days
    from public.invites order by expires_at desc limit 1`;
  assertEquals([row!.uses_left, Number(row!.days)], [2, 3]);
  const [plain] = await sql`select count(*) as n from public.invites i where i::text ilike ${`%${invite}%`}`;
  assertEquals(plain!.n, 0);
  assertEquals((await signup(invite)).status, 200);
  assertEquals((await script("einladung", "gibtsnicht")).code, 1);
  assertEquals((await script("einladung", "alle", "0")).code, 1);
});

test("schalter.ts: ai off wirkt bei der nächsten Anfrage, Unsinn wird abgelehnt", async () => {
  const user = await newAccount();
  assertEquals((await script("schalter", "ai", "off")).code, 0);
  assertEquals((await begin(user)).code, "ai_off");
  for (const args of [["ai", "aus"], ["ai"], ["daily_cap_microusd", "-1"], ["toString", "on"]]) {
    assertEquals((await script("schalter", ...args)).code, 1, args.join(" "));
  }
  assertMatch((await script("schalter")).text, /ai = off/);
});

test("konto-loeschen.ts: zeigt Konten und löscht genau eines", async () => {
  const [gone, stays] = [(await newSession()).userId, (await newSession()).userId];
  assert((await script("konto-loeschen")).text.includes(gone));
  assertEquals((await script("konto-loeschen", gone)).code, 0);
  assertEquals((await script("konto-loeschen", gone)).code, 1);
  const rows = await sql`select user_id from public.accounts where user_id in (${gone}, ${stays})`;
  assertEquals(rows.map((row) => row.user_id), [stays]);
});

const live = (...args: string[]) =>
  new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--allow-env",
      "--allow-net",
      "--allow-read=vertrag",
      "scripts/live.ts",
      ...args,
    ],
    env: { SUPABASE_URL: API, SUPABASE_SECRET_KEY: SECRET, SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
const left = async () => {
  const [row] = await sql`select count(*) as n from public.invites`;
  return [await userCount(), row!.n];
};

test("live.ts: am Stapel alles grün, nichts bleibt, ohne Bestätigung geschieht nichts", async () => {
  const before = await left();
  assertEquals((await live().output()).code, 1);
  assertEquals((await live("anderes.example").output()).code, 1);
  for (const ai of ["off", "on"]) {
    await setSwitch("ai", ai);
    const { code, stdout, stderr } = await live(new URL(API).host).output();
    const text = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr);
    assertEquals([code, text.trim().split("\n").at(-1)], [0, "alles grün"], text);
    assertStringIncludes(text, `${ai === "off" ? "ok    " : "–     "}  ai ausgeschaltet`);
    assertEquals(text.includes("nicht geprüft"), ai === "on");
    for (const secret of [SECRET, PUBLISHABLE, "eyJ"]) assert(!text.includes(secret));
    const [booked] = await sql`select count(*) as n from public.requests`;
    assertEquals(booked!.n, 0);
  }
  assertEquals(await left(), before);
});

test("live.ts: Wird es mittendrin abgebrochen, räumt es trotzdem auf", async () => {
  const before = await left();
  const running = live(new URL(API).host);
  await until("Konto angelegt", async () => await userCount() > before[0]!);
  running.kill("SIGHUP");
  assertEquals((await running.output()).code, 1);
  assertEquals(await left(), before);
});
