// Der Vertrag liegt in zwei Repos und trägt in beiden dieselbe Nummer. Hier zählt der Inhalt: Die Kopie muss Zeichen für
// Zeichen der im öffentlichen Repo der App sein, an genau dem Commit aus vertrag/STAND.
import { assertEquals, assertMatch } from "@std/assert";

const ROOT = new URL("../../", import.meta.url).pathname;

async function check(root: string): Promise<{ code: number; text: string }> {
  const temp = await Deno.makeTempDir();
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-run=git",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      `--config=${ROOT}deno.json`,
      `${root}scripts/vertrag.ts`,
      "--pruefen",
    ],
    env: { NO_COLOR: "1", TMPDIR: temp },
  }).output();
  const left = [...Deno.readDirSync(temp)].map(({ name }) => name);
  await Deno.remove(temp, { recursive: true });
  assertEquals(left, [], "Das Skript räumt auch nach einem Fehler auf");
  return { code, text: new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr) };
}

/** Prüft eine Kopie von Skript und Vertrag, in der `change` etwas verändert hat. */
async function changed(change: (vertrag: string) => void): Promise<{ code: number; text: string }> {
  const root = `${await Deno.makeTempDir()}/`;
  try {
    const { success } = await new Deno.Command("cp", {
      args: ["-r", `${ROOT}scripts`, `${ROOT}vertrag`, root],
    }).output();
    assertEquals(success, true);
    change(`${root}vertrag/`);
    return await check(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

const edit = (path: string, from: string | RegExp, to: string) => {
  const text = Deno.readTextFileSync(path);
  assertMatch(text, new RegExp(from));
  Deno.writeTextFileSync(path, text.replace(from, to));
};

Deno.test("Vertrag: Die Kopie gleicht dem Repo der App am Commit aus STAND", async () => {
  const commit = Deno.readTextFileSync(`${ROOT}vertrag/STAND`).trim().split("\n").at(-1)!.split(" ")[1]!;
  assertMatch(commit, /^[0-9a-f]{40}$/);
  const { code, text } = await check(ROOT);
  assertEquals(code, 0, text);
  assertMatch(text, new RegExp(`gleich mit ${commit.slice(0, 7)}`));
});

Deno.test("Vertrag: Eine geänderte Grenze fällt auf, auch bei gleicher Nummer", async () => {
  const { code, text } = await changed((vertrag) =>
    edit(`${vertrag}1/aktionen.json`, '"oldest_days" : 30', '"oldest_days" : 31')
  );
  assertEquals(code, 1);
  assertMatch(text, /weicht von [0-9a-f]{7} ab: aktionen\.json$/m);
});

Deno.test("Vertrag: Ein anderer Commit in STAND fällt auf, auch bei gleicher Nummer", async () => {
  // Der Stand, mit dem das Gespräch schon einmal nicht mehr zur App passte.
  const { code, text } = await changed((vertrag) =>
    edit(`${vertrag}STAND`, /[0-9a-f]{40}/, "9228a35daf132cfa4772afe1276dc24b7574cd80")
  );
  assertEquals(code, 1);
  assertMatch(text, /weicht von 9228a35 ab: .*aktionen\.json/);
});

Deno.test("Vertrag: Auch ein Absturz räumt auf", async () => {
  // STAND nennt eine Nummer, zu der es keinen Ordner gibt.
  const { code, text } = await changed((vertrag) => Deno.removeSync(`${vertrag}1`, { recursive: true }));
  assertEquals(code, 1);
  assertMatch(text, /^Abgebrochen: NotFound/m);
});
