// Gemeinsames für die Tests zu „Mit Apple anmelden“. Supabase Auth erreicht das nachgestellte Apple über den Container
// aus scripts/lokal.sh, unsere Function über `APPLE_BASE_URL`.
import { assertEquals } from "@std/assert";
import { FakeApple, idToken, newSub } from "../nachgestellt/apple.ts";
import { API, noteSecrets, PUBLISHABLE, type Session, test } from "./_hilfe.ts";
import { type Reply, reply } from "./_verbinden.ts";

const key = /^APPLE_PRIVATE_KEY=(.+)$/m.exec(Deno.readTextFileSync("supabase/functions/.env"))![1]!;

/** Wie `test`, dazu ein frisches nachgestelltes Apple. */
export function testApple(name: string, fn: (apple: FakeApple) => Promise<void>): void {
  test(name, async () => {
    const apple = new FakeApple(key);
    const server = Deno.serve({ port: 8788, hostname: "0.0.0.0", onListen: () => {} }, apple.handle);
    try {
      await fn(apple);
    } finally {
      apple.stop();
      await server.shutdown();
    }
  });
}

interface Login {
  sub?: string;
  email?: string;
  /** App-Token eines Kontos, mit dem Apple verknüpft werden soll. */
  link?: string;
  /** Abweichungen im Token von Apple. */
  token?: Partial<Parameters<typeof idToken>[0]>;
  /** Abweichungen in der Anfrage an Supabase Auth. */
  body?: Record<string, unknown>;
}

/** Wie die App: Nonce als SHA-256 an Apple, roh an Supabase Auth. */
export async function appleLogin({ sub = newSub(), email, link, token, body }: Login = {}): Promise<Reply> {
  const nonce = crypto.randomUUID();
  const id_token = await idToken({ sub, email, nonce, ...token });
  await noteSecrets(id_token);
  const headers = new Headers({ apikey: PUBLISHABLE, "content-type": "application/json" });
  if (link !== undefined) headers.set("authorization", `Bearer ${link}`);
  const answer = await reply(fetch(`${API}/auth/v1/token?grant_type=id_token`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      provider: "apple",
      id_token,
      nonce,
      ...link !== undefined && { link_identity: true },
      ...body,
    }),
  }));
  if (answer.status === 200) await noteSecrets(answer.body.access_token, answer.body.refresh_token);
  return answer;
}

export interface AppleSession extends Session {
  sub: string;
}

export async function newAppleSession(login: Login = {}): Promise<AppleSession> {
  const sub = login.sub ?? newSub();
  const { status, body } = await appleLogin({ ...login, sub });
  assertEquals(status, 200, `Anmelden mit Apple: ${JSON.stringify(body)}`);
  return { userId: body.user.id, token: body.access_token, refresh: body.refresh_token, sub };
}
