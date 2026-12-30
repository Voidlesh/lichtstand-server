// deno run -EN -R=vertrag scripts/live.ts <Rechnername aus SUPABASE_URL>
// Prüft ein laufendes Projekt mit einem Wegwerf-Konto und erfundenen Werten. Braucht dazu SUPABASE_PUBLISHABLE_KEY.
// Der Rechnername ist die Bestätigung, dass wirklich dieses Projekt gemeint ist. Räumt auch bei Strg+C und beim Ende der SSH-Verbindung auf.
import { hashCode, newCode } from "../supabase/functions/_shared/code.ts";
import { CONTRACTS } from "../vertrag/fassungen.ts";
import { adminFromEnv, fail, print } from "./_werkzeug.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const TIMEOUT_MS = 30_000;
/** Postgres: kein Recht. Jede andere Antwort heißt, dass die Sperre fehlt oder die Probe danebenging. */
const DENIED = "42501";

const admin = adminFromEnv();
const url = new URL(Deno.env.get("SUPABASE_URL")!);
const secret = Deno.env.get("SUPABASE_SECRET_KEY")!;
const publishable = Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
if (!publishable) fail("SUPABASE_PUBLISHABLE_KEY muss in der Umgebung stehen.");
if (Deno.args.length !== 1 || Deno.args[0] !== url.host) {
  fail(`Legt in ${url.host} ein Konto an und löscht es wieder. Zum Bestätigen: live.ts ${url.host}`);
}

const newest = Math.max(...Object.keys(CONTRACTS).map(Number));
const example = async (name: string): Promise<Json> =>
  JSON.parse(
    await Deno.readTextFile(new URL(`../vertrag/${newest}/beispiele/${name}.json`, import.meta.url)),
  );

const invite = newCode();
const inviteHash = await hashCode(invite);
const users = new Set<string>();
const stop = new AbortController();
let failed = false;
let isSignupUnclear = false;

/** Gibt nur Namen, Status und feste Codes aus, nie Schlüssel, Token oder Inhalte. */
function check(name: string, got: unknown, want: unknown): void {
  const isRight = JSON.stringify(got) === JSON.stringify(want);
  if (!isRight) failed = true;
  print(
    isRight ? `ok      ${name}` : `FEHLER  ${name}: ${JSON.stringify(got)} statt ${JSON.stringify(want)}`,
  );
}

interface Reply {
  status: number;
  body: Json;
}

async function call(path: string, key: string, token: string | null, init: RequestInit = {}): Promise<Reply> {
  const headers = new Headers({ apikey: key, "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(new URL(path, url), { ...init, headers, signal });
  const text = await response.text();
  try {
    return { status: response.status, body: text === "" ? null : JSON.parse(text) };
  } catch {
    return { status: response.status, body: null };
  }
}
const outcome = ({ status, body }: Reply) => [status, body?.code ?? null];
const send = (method: string, body?: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

/** Läuft auch nach Strg+C zu Ende, sonst bliebe ein Konto übrig, dessen Kennung niemand kennt. */
async function signup(code?: string): Promise<{ status: number; isInviteError: boolean; token: string }> {
  stop.signal.throwIfAborted();
  isSignupUnclear = true;
  const response = await fetch(new URL("/auth/v1/signup", url), {
    ...send("POST", code === undefined ? {} : { data: { invite: code } }),
    headers: { apikey: publishable!, "content-type": "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  const body = response.ok ? JSON.parse(text) : null;
  if (body) users.add(body.user.id);
  isSignupUnclear = false;
  return {
    status: response.status,
    isInviteError: text.includes("invite_invalid"),
    token: body?.access_token ?? "",
  };
}

/** Außer Apple darf kein Anbieter an sein: Nur dafür ist geprüft, dass ohne Code keine KI-Kosten entstehen. */
async function checkProviders(): Promise<void> {
  const { body } = await call("/auth/v1/settings", publishable!, null);
  const { apple, anonymous_users, ...others } = body?.external ?? {};
  check("Anonyme Anmeldung an", anonymous_users, true);
  check("Andere Anbieter aus", Object.keys(others).filter((name) => others[name] !== false), []);
  print(apple === true ? "ok      Anmelden mit Apple an" : "–       Anmelden mit Apple ist noch aus");
}

async function checkSignup(): Promise<string> {
  const { error } = await admin.from("invites").insert({
    code_hash: inviteHash,
    tier: "alle",
    uses_left: 1,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  });
  if (error) throw new Error(`Einladung nicht gespeichert (${error.code})`);
  const refused = async (name: string, code?: string) => {
    const { status, isInviteError } = await signup(code);
    check(`Anmeldung ${name} Code`, [status, isInviteError], [403, true]);
  };
  await refused("ohne");
  await refused("mit falschem", newCode());
  const { status, token } = await signup(invite);
  check("Anmeldung mit gültigem Code", status, 200);
  if (!token) throw new Error("Ohne Konto geht es nicht weiter");
  await refused("mit verbrauchtem", invite);
  return token;
}

/** Gibt die Freigabe-Nummern zurück. */
async function checkAccount(token: string): Promise<Record<string, number>> {
  const get = (token: string | null) => call("/functions/v1/account", publishable!, token);
  check("account ohne Token", outcome(await get(null)), [401, "unauthorized"]);
  check("account mit falschem Token", outcome(await get("falsch")), [401, "unauthorized"]);
  const { status, body } = await get(token);
  check("account", [status, Object.keys(body ?? {}).sort()], [
    200,
    ["apple", "features", "models", "needs_invite", "photos_left", "quota", "sharing"],
  ]);
  return body?.sharing ?? {};
}

async function checkSync(token: string, userId: string, sharing: Record<string, number>): Promise<void> {
  const data = await example("bereich-sleep");
  const path = "/functions/v1/sync/areas/sleep";
  const put = (data: Json) =>
    call(path, publishable!, token, send("PUT", { ...head, sharing: sharing.sleep, data }));
  const head = { schema: data.schema, as_of: data.as_of };
  const stored = async (): Promise<string[]> => {
    const { data, error } = await admin.from("areas").select("payload").eq("user_id", userId);
    if (error) throw new Error(`areas nicht lesbar (${error.code})`);
    return data.map(({ payload }) => payload);
  };

  check("Bereich mit fremdem Feld", outcome(await put({ ...data, fremd: 1 })), [400, "invalid_request"]);
  check("davon ist nichts gespeichert", (await stored()).length, 0);
  check("Bereich übertragen", outcome(await put(data)), [204, null]);
  const [payload = "", ...more] = await stored();
  const bytes = Uint8Array.from(payload.slice(2).match(/../g) ?? [], (pair) => parseInt(pair, 16));
  const isReadable = new TextDecoder("latin1").decode(bytes).includes("asleep_min");
  check("Bereich liegt verschlüsselt da", [more.length, bytes.length > 0, isReadable], [0, true, false]);
  check("Bereich löschen", outcome(await call(path, publishable!, token, send("DELETE"))), [204, null]);
  check("danach ist er weg", (await stored()).length, 0);
}

async function checkSwitches(): Promise<Record<string, string>> {
  const { data, error } = await admin.from("switches").select("key, value");
  if (error) throw new Error(`switches nicht lesbar (${error.code})`);
  const switches = Object.fromEntries(data.map(({ key, value }) => [key, value]));
  // Fehlt die Zeile, liefen die Functions vor der Migration: Dann prüft niemand den Schalter.
  if (Object.hasOwn((CONTRACTS as Record<number, { aktionen: object }>)[newest]!.aktionen, "research")) {
    check("Schalter research ist da", "research" in switches, true);
  }
  return switches;
}

/**
 * Eine gültige Frage geht nur hinaus, wenn die KI aus ist, sonst würde sie Geld kosten. Die leere lehnt der Server
 * immer ab, bevor er reserviert oder Claude fragt.
 */
async function checkAi(token: string, userId: string): Promise<void> {
  const ask = async (token: string | null, question: Json) =>
    outcome(await call("/functions/v1/ai", publishable!, token, send("POST", question)));
  check("ai ohne Token", await ask(null, {}), [401, "unauthorized"]);
  check("ai mit leerer Frage", await ask(token, {}), [400, "invalid_request"]);
  const { ai } = await checkSwitches();
  if (ai === "off") {
    check("ai ausgeschaltet", await ask(token, await example("anfrage-erste-frage")), [503, "ai_off"]);
  } else print("–       ai ausgeschaltet: nicht geprüft, der Schalter steht nicht auf off");
  // Nach dem Löschen des Kontos trägt eine Buchung keine Kennung mehr, deshalb jetzt.
  check("nichts reserviert oder gebucht", await rowsOf("requests", userId), 0);
}

/** Anzahl der Zeilen dieses Kontos, bei einem Fehler dessen Code. */
async function rowsOf(table: string, userId: string): Promise<number | string | null> {
  const { count, error } = await admin.from(table).select("*", { count: "exact", head: true })
    .eq("user_id", userId);
  return error ? `Fehler ${error.code}` : count;
}

/** Tabellen und Funktionen nennt die Schnittstelle selbst, neue sind also dabei. */
async function checkRights(token: string): Promise<void> {
  const { body } = await call("/rest/v1/", secret, null);
  const tables = Object.entries<Json>(body?.definitions ?? {});
  const functions = Object.entries<Json>(body?.paths ?? {}).filter(([path]) => path.startsWith("/rpc/"));
  check("Tabellen und Funktionen gefunden", [tables.length > 5, functions.length > 5], [true, true]);

  for (const [who, token_] of [["Schlüssel der App", null], ["Token der App", token]] as const) {
    const open: string[] = [];
    const attempt = async (name: string, path: string, init: RequestInit) => {
      const { status, body } = await call(path, publishable!, token_, init);
      if (body?.code !== DENIED) open.push(`${name} (${status})`);
    };
    for (const [table, { properties, required }] of tables) {
      // Trifft keine Zeile und legt keine an: Diese Spalte ist nie leer.
      const column = required?.[0] ?? Object.keys(properties)[0];
      const path = `/rest/v1/${table}`;
      const nothing = `${path}?${column}=is.null`;
      await attempt(`GET ${table}`, `${path}?limit=0`, { method: "GET" });
      await attempt(`POST ${table}`, path, send("POST", { [column]: null }));
      await attempt(`PATCH ${table}`, nothing, send("PATCH", { [column]: null }));
      await attempt(`DELETE ${table}`, nothing, { method: "DELETE" });
    }
    for (const [path, { post }] of functions) {
      const { schema } = post.parameters.find((one: Json) => one.in === "body") ?? {};
      const args = Object.fromEntries(Object.keys(schema?.properties ?? {}).map((name) => [name, null]));
      await attempt(path.slice(1), `/rest/v1${path}`, send("POST", args));
    }
    check(`Tabellen und Funktionen gesperrt für: ${who}`, open, []);
  }
}

async function checkDeletion(token: string, userId: string): Promise<void> {
  const remove = (body?: Json) => call("/functions/v1/account", publishable!, token, send("DELETE", body));
  // Kommt der Inhalt nicht an, erführe der Server auch nie den Code, mit dem er Apple widerrufen kann.
  check("Konto löschen mit fremdem Feld", outcome(await remove({ fremd: 1 })), [400, "invalid_request"]);
  check("Konto löschen", outcome(await remove()), [204, null]);
  check("Token gilt danach nicht mehr", outcome(await remove()), [401, "unauthorized"]);
  const { error } = await admin.auth.admin.getUserById(userId);
  check("Anmeldung ist weg", error?.status, 404);
  for (const table of ["accounts", "areas", "connections", "changes"]) {
    check(`keine Reste in ${table}`, await rowsOf(table, userId), 0);
  }
}

/** Löscht nur, was dieser Lauf angelegt hat. */
async function cleanUp(): Promise<void> {
  for (const id of users) {
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error && error.status !== 404) check(`Aufräumen: Konto ${id} löschen`, error.status, 404);
  }
  const { error } = await admin.from("invites").delete().eq("code_hash", inviteHash);
  check("Aufgeräumt", error?.code ?? null, null);
  if (isSignupUnclear) {
    check(
      "Eine Anmeldung blieb ohne Antwort, in konto-loeschen.ts nach einem neuen Konto sehen",
      false,
      true,
    );
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  Deno.addSignalListener(signal, () => stop.abort(new Error("abgebrochen")));
}
try {
  await checkProviders();
  const token = await checkSignup();
  const [userId] = users;
  const sharing = await checkAccount(token);
  await checkSync(token, userId!, sharing);
  await checkAi(token, userId!);
  await checkRights(token);
  await checkDeletion(token, userId!);
} catch (caught) {
  failed = true;
  print(`FEHLER  ${caught instanceof Error ? caught.message : "unbekannt"}`);
} finally {
  await cleanUp();
}
print(failed ? "rot" : "alles grün");
Deno.exit(failed ? 1 : 0);
