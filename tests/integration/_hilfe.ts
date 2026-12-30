// Gemeinsames für die Tests am lokalen Stapel. Werte kommen aus .env.lokal (scripts/lokal.sh).
import { assertEquals } from "@std/assert";
import postgres from "postgres";
import { hashCode, newCode } from "../../supabase/functions/_shared/code.ts";

function env(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} fehlt, zuerst scripts/lokal.sh`);
  return value;
}

export const API = env("API_URL");
export const PUBLISHABLE = env("PUBLISHABLE_KEY");
export const SECRET = env("SECRET_KEY");

/** Als Eigentümer der Tabellen. bigint kommt als number, hier reichen 53 Bit. */
export const sql = postgres(env("DB_URL"), {
  max: 12,
  onnotice: false,
  types: {
    int8: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) },
  },
});

export const SONNET = "claude-sonnet-5-6";
export const OPUS = "claude-opus-5-6";
export const HAIKU = "claude-haiku-5-5";

/** Der längste Test braucht unter 20 s. */
const TEST_LIMIT_MS = 90_000;

/** Offene Verbindungen des Pools sind gewollt. Jeder Test beginnt mit leeren Büchern und endet spätestens nach 90 s. */
export function test(name: string, fn: () => Promise<void>): void {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      await reset();
      const late = Promise.withResolvers<never>();
      const timer = setTimeout(() => late.reject(new Error("Zeitgrenze für einen Test")), TEST_LIMIT_MS);
      await Promise.race([fn(), late.promise]).finally(() => clearTimeout(timer));
    },
  });
}

export async function reset(): Promise<void> {
  await sql`truncate public.requests, public.spend`;
  await setSwitch("ai", "on");
  await setSwitch("sync", "on");
  await setSwitch("mcp", "on");
  await setSwitch("research", "off");
  await setSwitch("mcp_url", `${API}/functions/v1/mcp`);
  await setSwitch("daily_cap_microusd", "3000000");
  await setSwitch("monthly_cap_microusd", "20000000");
  await setSwitch("daily_new_accounts", "100000");
}

export async function setSwitch(key: string, value: string): Promise<void> {
  await sql`insert into public.switches (key, value) values (${key}, ${value})
    on conflict (key) do update set value = excluded.value`;
}

/** Für scripts/protokolle.sh: Nichts davon darf in einem Protokoll stehen. */
export async function noteSecrets(...values: string[]): Promise<void> {
  await Deno.writeTextFile(".geheim.lokal", values.map((value) => `${value}\n`).join(""), { append: true });
}

export async function invite(uses = 1, expiresInSeconds = 3600, tier = "alle"): Promise<string> {
  const code = newCode();
  await noteSecrets(code, code.replace("-", ""));
  const expires = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
  await sql`insert into public.invites (code_hash, tier, uses_left, expires_at)
    values (${await hashCode(code)}, ${tier}, ${uses}, ${expires})`;
  return code;
}

export async function usesLeft(code: string): Promise<number> {
  const [row] = await sql`select uses_left from public.invites where code_hash = ${await hashCode(code)}`;
  return row!.uses_left;
}

export async function userCount(): Promise<number> {
  const [row] = await sql`select count(*) as n from auth.users`;
  return row!.n;
}

/** Wie die App: anonym, mit dem Code in den Metadaten. */
export function signup(code?: string): Promise<Response> {
  return fetch(`${API}/auth/v1/signup`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE, "content-type": "application/json" },
    body: JSON.stringify(code === undefined ? {} : { data: { invite: code } }),
  });
}

export interface Session {
  userId: string;
  token: string;
  refresh: string;
}

export async function newSession(): Promise<Session> {
  const response = await signup(await invite());
  const body = await response.json();
  assertEquals(response.status, 200, `Anmelden: ${body.code ?? body.error_code}`);
  await noteSecrets(body.access_token, body.refresh_token);
  return { userId: body.user.id, token: body.access_token, refresh: body.refresh_token };
}

/** Konto ohne Umweg über die Anmeldung, für Tests, die nur SQL brauchen. */
export async function newAccount(): Promise<string> {
  const id = crypto.randomUUID();
  await sql`insert into auth.users (id, aud, role, is_anonymous, raw_user_meta_data)
    values (${id}, 'authenticated', 'authenticated', true, jsonb_build_object('invite', ${await invite()}::text))`;
  return id;
}

export function callFunction(name: string, token: string | null, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers({ apikey: PUBLISHABLE, "content-type": "application/json" });
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  return fetch(`${API}/functions/v1/${name}`, { ...init, headers });
}

export interface Begin {
  ok: boolean;
  id: string;
  day: string;
  reserved: number;
  code?: string;
  resets_at?: string;
}

export async function begin(
  user: string,
  { kind = "chat", model = SONNET, images = 0 as number | null, at = new Date().toISOString() } = {},
): Promise<Begin> {
  const [row] = await sql`
    select intern.begin_request(${user}::uuid, ${kind}, ${model}, ${images}::int, ${at}::timestamptz) as r`;
  return row!.r;
}

export async function finish(
  id: string,
  { input = 0, cache_write = 0, cache_read = 0, output = 0, searches = undefined as number | undefined } = {},
): Promise<void> {
  // Ohne `searches` wie eine Function von vor der Recherche.
  const usage = JSON.stringify({ input, cache_write, cache_read, output, searches });
  await sql`select public.finish_request(${id}::uuid, ${usage}::text::jsonb)`;
}

/** Gebuchte Summe je Tag, Tage ohne Buchung fehlen. */
export async function spend(): Promise<Record<string, number>> {
  const rows =
    await sql`select day::text as day, microusd from public.spend where microusd <> 0 order by day`;
  return Object.fromEntries(rows.map((row) => [row.day, row.microusd]));
}

export async function spendTotal(): Promise<number> {
  return Object.values(await spend()).reduce((a, b) => a + b, 0);
}

export async function until(what: string, done: () => Promise<boolean>, seconds = 15): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`Nach ${seconds} s nicht eingetreten: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Ersetzt eine SQL-Funktion für die Dauer von `fn` und stellt sie danach wieder her. */
export async function withReplaced(
  name: string,
  replacement: string,
  fn: () => Promise<void>,
): Promise<void> {
  const [row] = await sql`select pg_get_functiondef(${name}::regprocedure) as source`;
  await sql.unsafe(replacement);
  try {
    await fn();
  } finally {
    await sql.unsafe(row!.source);
  }
}
