// Gemeinsames für die Tests zu eigenen KIs: die KI, die Seite und die App als drei getrennte Beteiligte.
import { assertEquals } from "@std/assert";
import { API, callFunction, newSession, noteSecrets, PUBLISHABLE, type Session } from "./_hilfe.ts";
import { CONTRACT, type Json } from "./_ki.ts";

export const PAGE = "http://127.0.0.1:3000";
export const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

export interface Reply {
  status: number;
  // deno-lint-ignore no-explicit-any
  body: any;
  headers: Headers;
}

export async function reply(request: Promise<Response>): Promise<Reply> {
  const response = await request;
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch { /* leer oder kein JSON */ }
  return { status: response.status, body, headers: response.headers };
}

const base64url = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });

/** Eine KI, wie sie sich bei Supabase Auth selbst anmeldet. Ihre Angaben sind frei erfunden. */
export class Ai {
  verifier = "";
  private constructor(readonly clientId: string, readonly redirect: string) {}

  static async register(redirect = CLAUDE, name = "Claude"): Promise<Ai> {
    const { status, body } = await reply(fetch(`${API}/auth/v1/oauth/clients/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }));
    assertEquals(status, 201, `Registrieren: ${JSON.stringify(body)}`);
    return new Ai(body.client_id, redirect);
  }

  /** Öffnet die Anmeldung wie ein Browser und gibt die Adresse der Seite zurück. */
  async authorize(): Promise<URL> {
    this.verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.verifier));
    const query = new URLSearchParams({
      response_type: "code",
      client_id: this.clientId,
      redirect_uri: this.redirect,
      code_challenge: base64url(new Uint8Array(hash)),
      code_challenge_method: "S256",
      state: "zustand",
      resource: `${API}/functions/v1/mcp`,
    });
    const response = await fetch(`${API}/auth/v1/oauth/authorize?${query}`, { redirect: "manual" });
    await response.body?.cancel();
    return new URL(response.headers.get("location")!);
  }

  /** Neuer Vorgang, zurück kommt nur seine Kennung. */
  async begin(): Promise<string> {
    return (await this.authorize()).searchParams.get("authorization_id")!;
  }

  private async token(fields: Record<string, string>): Promise<Reply> {
    const body = new URLSearchParams({ client_id: this.clientId, ...fields });
    const result = await reply(fetch(`${API}/auth/v1/oauth/token`, { method: "POST", body }));
    if (result.status === 200) await noteSecrets(result.body.access_token, result.body.refresh_token);
    return result;
  }

  exchange(target: string): Promise<Reply> {
    return this.token({
      grant_type: "authorization_code",
      code: new URL(target).searchParams.get("code")!,
      code_verifier: this.verifier,
      redirect_uri: this.redirect,
    });
  }

  refresh(refresh_token: string): Promise<Reply> {
    return this.token({ grant_type: "refresh_token", refresh_token });
  }
}

const post = (body: unknown, method = "POST"): RequestInit => ({ method, body: JSON.stringify(body) });

/** Die Seite im Browser: kein Konto, nur Code und `poll`. */
export const page = {
  call: (path: string, body: unknown, origin = PAGE): Promise<Reply> =>
    reply(fetch(`${API}/functions/v1/connect/${path}`, {
      ...post(body),
      headers: { origin, "content-type": "application/json" },
    })),
  claim: async (authorization_id: string, code: string): Promise<Reply> => {
    const result = await page.call("claim", { authorization_id, code });
    if (result.status === 200) await noteSecrets(result.body.poll);
    return result;
  },
  poll: (poll: string): Promise<Reply> => page.call("poll", { poll }),
};

/** Die App auf dem iPhone. */
export class App {
  constructor(readonly session: Session) {}

  static async signedIn(): Promise<App> {
    return new App(await newSession());
  }

  call(path: string, init: RequestInit = {}): Promise<Reply> {
    return reply(callFunction(path, this.session.token, init));
  }

  async code(): Promise<string> {
    const { status, body } = await this.call("connect/pairings", { method: "POST" });
    assertEquals(status, 200, JSON.stringify(body));
    await noteSecrets(body.code, body.code.replace("-", ""));
    return body.code;
  }

  current = async (): Promise<Json> => (await this.call("connect/pairings/current")).body;
  confirm = (number: number): Promise<Reply> => this.call("connect/confirm", post({ number }));
  deny = (): Promise<Reply> => this.call("connect/deny", { method: "POST" });
  approve = (redirect_url: string, areas = ["sleep"], write_areas: string[] = []): Promise<Reply> =>
    this.call("connect/approve", post({ areas, write_areas, redirect_url }));

  private auth(path: string, init: RequestInit = {}): Promise<Reply> {
    const headers = {
      apikey: PUBLISHABLE,
      authorization: `Bearer ${this.session.token}`,
      "content-type": "application/json",
    };
    return reply(fetch(`${API}/auth/v1/${path}`, { ...init, headers }));
  }

  /** Zustimmung direkt bei Supabase Auth. Gilt eine alte noch, liefert schon das GET die Adresse. */
  async consent(authorization: string): Promise<string> {
    const path = `oauth/authorizations/${authorization}`;
    const details = await this.auth(path);
    if (details.body.redirect_url) return details.body.redirect_url;
    return (await this.auth(`${path}/consent`, post({ action: "approve" }))).body.redirect_url;
  }

  revokeGrant = (client: string): Promise<Reply> =>
    this.auth(`user/oauth/grants?client_id=${client}`, { method: "DELETE" });

  connections = async (): Promise<Json[]> => (await this.call("connect/connections")).body.connections;
  rights = (id: string, areas: string[], write_areas: string[] = []): Promise<Reply> =>
    this.call(`connect/connections/${id}`, post({ areas, write_areas }, "PATCH"));
  disconnect = (id: string): Promise<Reply> => this.call(`connect/connections/${id}`, { method: "DELETE" });

  changes = async (): Promise<Json[]> => {
    const { status, body } = await this.call("sync/changes");
    assertEquals(status, 200, JSON.stringify(body));
    return body.changes;
  };
  report = (id: string, state: unknown, reason?: unknown): Promise<Reply> =>
    this.call(`sync/changes/${id}`, post({ state, reason }));

  private sharing?: Record<string, number>;

  /** Beginn einer Freigabe: Diese Nummern schickt die App mit, bis sie wieder eine beginnt. */
  async startSharing(): Promise<Record<string, number>> {
    return this.sharing = (await this.call("account")).body.sharing ?? {};
  }

  async put(area: string, data: Json, change: Json = {}): Promise<Reply> {
    const { [area]: sharing } = this.sharing ?? await this.startSharing();
    const body = { schema: data.schema, as_of: data.as_of, sharing, data, ...change };
    return this.call(`sync/areas/${area}`, post(body, "PUT"));
  }
}

export interface Connected {
  ai: Ai;
  token: string;
  refresh: string;
  id: string;
}

/** Der ganze Weg, wie er gedacht ist. */
export async function connectAi(
  app: App,
  { areas = ["sleep"], write_areas = [] as string[], ai = undefined as Ai | undefined } = {},
): Promise<Connected> {
  ai ??= await Ai.register();
  const code = await app.code();
  const { body: { poll, number } } = await page.claim(await ai.begin(), code);
  const { authorization_id } = (await app.confirm(number)).body;
  const approved = await app.approve(await app.consent(authorization_id), areas, write_areas);
  assertEquals(approved.status, 204, JSON.stringify(approved.body));
  const { redirect_url } = (await page.poll(poll)).body;
  const { status, body } = await ai.exchange(redirect_url);
  assertEquals(status, 200, `Token: ${JSON.stringify(body)}`);
  const connection = (await app.connections()).find(({ client_id }) => client_id === ai.clientId)!;
  return { ai, token: body.access_token, refresh: body.refresh_token, id: connection.id };
}

let requestId = 0;

/** Ein einzelner Aufruf in der älteren Schreibweise, die jeder Client kann. */
export async function mcp(token: string | null, method: string, params: Json = {}): Promise<Reply> {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await reply(fetch(`${API}/functions/v1/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
  }));
  const event = typeof response.body === "string" && /^data: (.+)$/m.exec(response.body);
  return event ? { ...response, body: JSON.parse(event[1]!) } : response;
}

export async function tools(token: string): Promise<string[]> {
  const { body } = await mcp(token, "tools/list");
  return body.result.tools.map(({ name }: Json) => name);
}

export interface ToolAnswer {
  status: number;
  isError: boolean;
  text: string;
  json: Json;
}

export async function callTool(token: string, name: string, args: Json = {}): Promise<ToolAnswer> {
  const { status, body } = await mcp(token, "tools/call", { name, arguments: args });
  const text = body?.result?.content?.[0]?.text ?? JSON.stringify(body?.error ?? body);
  let json: Json = {};
  try {
    json = JSON.parse(text);
  } catch { /* Meldung */ }
  return { status, isError: Boolean(body?.result?.isError ?? body?.error), text, json };
}

/** Beispiel aus dem neuesten Vertrag. Vertrag 1 hat die Bereiche noch in Schema 1. */
export function example(area: string, contract = CONTRACT): Json {
  const url = new URL(`../../vertrag/${contract}/beispiele/bereich-${area}.json`, import.meta.url);
  return JSON.parse(Deno.readTextFileSync(url));
}

export const AREAS = [
  "sleep",
  "recovery",
  "load",
  "stress",
  "vitals",
  "training",
  "nutrition",
  "journal",
  "body",
];
