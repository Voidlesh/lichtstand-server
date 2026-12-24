// Anthropic-Profil: eines je Konto, beim ersten GET /account, ohne persönliche Angaben.
import { assertEquals } from "@std/assert";
import { callFunction, newSession, sql, until } from "./_hilfe.ts";
import { testAi } from "./_ki.ts";

const profileOf = async (userId: string): Promise<string | null> => {
  const [row] = await sql`select anthropic_profile from public.accounts where user_id = ${userId}`;
  return row!.anthropic_profile;
};

testAi("Profil entsteht einmal und trägt keine Angaben", async (anthropic) => {
  const { userId, token } = await newSession();
  const get = async () => {
    const response = await callFunction("account", token);
    await response.body?.cancel();
    assertEquals(response.status, 200);
  };
  await get();
  await until("Profil gespeichert", async () => await profileOf(userId) !== null);
  assertEquals(await profileOf(userId), "uprof_nachgestellt1");
  await get();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const created = anthropic.to("/v1/user_profiles");
  assertEquals(created.map(({ body }) => body), [{}]);
});

testAi("Scheitert das Anlegen, geht es ohne weiter und beim nächsten Mal neu", async (anthropic) => {
  const { userId, token } = await newSession();
  const created = () => anthropic.to("/v1/user_profiles").length;
  anthropic.profileStatus = 500;
  const response = await callFunction("account", token);
  await response.body?.cancel();
  assertEquals(response.status, 200);
  await until("Versuch kam an", () => Promise.resolve(created() === 1));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assertEquals([created(), await profileOf(userId)], [1, null], "nie von selbst wiederholt");

  anthropic.profileStatus = 200;
  await (await callFunction("account", token)).body?.cancel();
  await until("Profil gespeichert", async () => await profileOf(userId) !== null);
  assertEquals(created(), 2);
});

const waiting = async (): Promise<string[]> =>
  (await sql`select profile from public.deleted_profiles order by profile`).map(({ profile }) => profile);

testAi(
  "Konto gelöscht, egal wie: Das Profil geht mit, nach einer Störung beim nächsten Mal",
  async (anthropic) => {
    await sql`truncate public.deleted_profiles`;
    const get = async (token: string) => await (await callFunction("account", token)).body?.cancel();
    const withProfile = async () => {
      const session = await newSession();
      await get(session.token);
      await until("Profil gespeichert", async () => await profileOf(session.userId) !== null);
      return { ...session, profile: (await profileOf(session.userId))! };
    };
    const gone = async (profile: string) => {
      const done = async () => !anthropic.profiles.has(profile) && (await waiting()).length === 0;
      await until("Profil gelöscht", done, 6).catch(() => {});
      assertEquals([anthropic.profiles.has(profile), await waiting()], [false, []]);
    };
    const [app, script, night, trouble, witness] = [
      await withProfile(),
      await withProfile(),
      await withProfile(),
      await withProfile(),
      await withProfile(),
    ];
    assertEquals((await callFunction("account", app.token, { method: "DELETE" })).status, 204);
    await gone(app.profile);

    // So löscht konto-loeschen.ts.
    await sql`delete from auth.users where id = ${script.userId}`;
    assertEquals(await waiting(), [script.profile]);
    await get(witness.token);
    await gone(script.profile);

    await sql`update public.accounts set last_seen = current_date - 200 where user_id = ${night.userId}`;
    await sql`select intern.nightly(now())`;
    assertEquals(await waiting(), [night.profile]);
    await get(witness.token);
    await gone(night.profile);

    anthropic.deleteStatus = 500;
    const tries = () =>
      anthropic.to(`/v1/user_profiles/${trouble.profile}`).filter(({ method }) => method === "DELETE").length;
    assertEquals((await callFunction("account", trouble.token, { method: "DELETE" })).status, 204);
    await until("versucht", () => Promise.resolve(tries() > 0));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const before = tries();
    await get(witness.token);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assertEquals([tries(), await waiting()], [before, [trouble.profile]], "erst nach einer Stunde wieder");
    anthropic.deleteStatus = 200;
    await sql`update public.deleted_profiles set tried_at = now() - interval '61 minutes'`;
    await get(witness.token);
    await gone(trouble.profile);
    assertEquals(await profileOf(witness.userId), witness.profile);
  },
);

testAi("Konto während des Anlegens gelöscht: Das neue Profil ist vorgemerkt", async (anthropic) => {
  await sql`truncate public.deleted_profiles`;
  const { userId, token } = await newSession();
  await sql`create function intern.probe() returns trigger language plpgsql as $$ begin return null; end $$`;
  // Ein Update ohne Wirkung sieht aus wie ein Konto, das inzwischen fehlt.
  await sql`create trigger probe before update of anthropic_profile on public.accounts
    for each row execute function intern.probe()`;
  try {
    await (await callFunction("account", token)).body?.cancel();
    await until("vorgemerkt", async () => (await waiting()).length === 1, 6).catch(() => {});
    assertEquals([await profileOf(userId), await waiting()], [null, [...anthropic.profiles]]);
  } finally {
    await sql`drop trigger probe on public.accounts`;
    await sql`drop function intern.probe()`;
  }
});
