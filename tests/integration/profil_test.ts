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

testAi(
  "Konto gelöscht: Das Profil bei Anthropic geht mit, eine Störung dort hält nichts auf",
  async (anthropic) => {
    const profilePath = "/v1/user_profiles/uprof_nachgestellt1";
    const deleted = () => anthropic.to(profilePath).filter(({ method }) => method === "DELETE").length;
    const withProfile = async () => {
      const session = await newSession();
      await (await callFunction("account", session.token)).body?.cancel();
      await until("Profil gespeichert", async () => await profileOf(session.userId) !== null);
      return session;
    };
    const first = await withProfile();
    assertEquals((await callFunction("account", first.token, { method: "DELETE" })).status, 204);
    await until("Profil gelöscht", () => Promise.resolve(anthropic.profiles.size === 0), 6).catch(() => {});
    assertEquals([anthropic.profiles.size, deleted()], [0, 1]);

    const second = await withProfile();
    anthropic.deleteStatus = 500;
    assertEquals((await callFunction("account", second.token, { method: "DELETE" })).status, 204);
    const [left] = await sql`select count(*) as n from auth.users where id = ${second.userId}`;
    assertEquals(left!.n, 0);
    await until("dreimal versucht", () => Promise.resolve(deleted() === 4), 20);
  },
);
