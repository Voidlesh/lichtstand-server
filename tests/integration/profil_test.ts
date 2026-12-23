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
