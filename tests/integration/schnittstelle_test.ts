// Über die offene Schnittstelle erreicht niemand Tabellen oder Funktionen. Neue sind automatisch dabei.
import { assert, assertEquals } from "@std/assert";
import { API, invite, newSession, PUBLISHABLE, SONNET, sql, test, usesLeft } from "./_hilfe.ts";
import { App, connectAi } from "./_verbinden.ts";

/** Postgres: kein Recht. Jeder andere Fehler hieße, dass der Test am Recht vorbeiging. */
const DENIED = "42501";

async function callers(): Promise<Record<string, HeadersInit>> {
  const app = await App.signedIn();
  const { token: aiToken } = await connectAi(app);
  const signedIn = (token: string) => ({
    apikey: PUBLISHABLE,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
  return {
    "publishable Key": { apikey: PUBLISHABLE, "content-type": "application/json" },
    "App-Token": signedIn(app.session.token),
    "Token einer KI": signedIn(aiToken),
  };
}

async function snapshot(tables: string[]): Promise<string> {
  const parts = [];
  for (const table of tables) {
    const [row] = await sql`
      select coalesce(jsonb_agg(to_jsonb(t) order by t::text), '[]')::text as rows from ${
      sql(`public.${table}`)
    } t`;
    parts.push(`${table}: ${row!.rows}`);
  }
  return parts.join("\n");
}

test("Jede Tabelle in public lehnt Lesen, Schreiben, Ändern und Löschen ab", async () => {
  const tables = await sql`
    select c.relname as name, min(a.attname) as col
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
    group by c.relname order by c.relname`;
  assert(tables.length >= 6, "Tabellen nicht gefunden");
  const names = tables.map((table) => table.name);

  for (const [who, headers] of Object.entries(await callers())) {
    await sql`insert into public.spend values ('2026-01-01', 1) on conflict do nothing`;
    const before = await snapshot(names);
    for (const { name, col } of tables) {
      const url = `${API}/rest/v1/${name}`;
      const body = JSON.stringify({ [col]: null });
      const attempts: [string, string, string | undefined][] = [
        ["GET", url, undefined],
        ["POST", url, body],
        ["PATCH", `${url}?${col}=not.is.null`, body],
        ["DELETE", `${url}?${col}=not.is.null`, undefined],
      ];
      for (const [method, address, payload] of attempts) {
        const response = await fetch(address, { method, headers, body: payload });
        const result = await response.json();
        assertEquals(result.code, DENIED, `${who}: ${method} ${name}, Status ${response.status}`);
      }
    }
    assertEquals(await snapshot(names), before, who);
  }
});

test("Jede Funktion in public lehnt den Aufruf ab, nichts wird gebucht", async () => {
  const code = await invite();
  const { userId } = await newSession();
  // Echte Werte, damit ein erlaubter Aufruf wirklich etwas täte.
  const byName: Record<string, unknown> = {
    p_user: userId,
    p_kind: "chat",
    p_model: SONNET,
    p_images: 0,
    p_id: crypto.randomUUID(),
    p_usage: { input: 1, cache_write: 0, cache_read: 0, output: 1 },
    p_code_hash: "x",
    p_authorization: "x",
    p_address_allowed: true,
    p_number: 10,
    p_poll_hash: "x",
    p_pairing: crypto.randomUUID(),
    p_areas: ["sleep"],
    p_write_areas: [],
    p_redirect: "",
    p_area: "sleep",
    p_client: crypto.randomUUID(),
    p_sharing: 1,
    p_schema: 1,
    p_as_of: new Date().toISOString(),
    p_payload: "",
    p_issued: new Date().toISOString(),
    p_connection: crypto.randomUUID(),
    p_rights: 1,
    p_action: "log_drink",
    p_args: null,
    p_fingerprint: "x",
    p_undo: null,
    p_replaces: false,
    p_state: "applied",
    p_reason: null,
    event: { user: { user_metadata: { invite: code } } },
  };
  const functions = await sql`
    select proname as name, coalesce(proargnames[1:pronargs], '{}') as args
    from pg_proc where pronamespace = 'public'::regnamespace order by proname`;
  assert(functions.length >= 3, "Funktionen nicht gefunden");

  for (const [who, headers] of Object.entries(await callers())) {
    for (const { name, args } of functions) {
      const body: Record<string, unknown> = {};
      for (const arg of args) {
        assert(arg in byName, `Wert für ${name}(${arg}) im Test ergänzen`);
        body[arg] = byName[arg];
      }
      const response = await fetch(`${API}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const result = await response.json();
      assertEquals(result?.code, DENIED, `${who}: ${name}, Status ${response.status}`);
    }
  }
  const [booked] = await sql`select count(*) as n from public.requests`;
  assertEquals(booked!.n, 0);
  assertEquals(await usesLeft(code), 1);
});

test("Schema intern und GraphQL sind nicht erreichbar", async () => {
  for (const [who, headers] of Object.entries(await callers())) {
    for (const path of ["prices", "reservations", "rpc/check_invite", "rpc/nightly", "rpc/begin_request"]) {
      const response = await fetch(`${API}/rest/v1/${path}`, {
        method: "POST",
        headers: { ...headers, "content-profile": "intern" },
        body: "{}",
      });
      assertEquals((await response.json()).code, "PGRST106", `${who}: ${path}`);
    }
    const response = await fetch(`${API}/graphql/v1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "{ __typename }" }),
    });
    // Kong leitet an PostgREST weiter, dort ist graphql_public nicht freigegeben.
    assertEquals([response.status, (await response.json()).code], [406, "PGRST106"], `${who}: GraphQL`);
  }
});

test("rechte.sql findet keine Lücke", async () => {
  const source = await Deno.readTextFile(new URL("../../scripts/rechte.sql", import.meta.url));
  const gaps = await sql.unsafe(source);
  assertEquals(gaps.map((row) => `${row.luecke}: ${row.name}`), []);
});
