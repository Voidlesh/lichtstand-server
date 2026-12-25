// Holt den Vertrag mit der App aus deren Repo oder vergleicht die Kopie damit.
//   deno task vertrag <Commit>     holt Vertrag/ nach vertrag/<Nummer>/, behält die letzten sieben Nummern
//   deno task vertrag --pruefen    vergleicht jede Kopie mit ihrem Commit und mit main der App
import { fail, print } from "./_werkzeug.ts";

const REPO = "https://github.com/voidorga/lichtstand-app.git";
const ROOT = new URL("../vertrag/", import.meta.url);
/** Auf main der App liegt noch eine ältere Nummer, die neueren kommen dort nach und nach an. */
const KEEP = 7;

type Files = Map<string, string>;

const run = async (cwd: string, ...args: string[]): Promise<string | null> => {
  const { success, stdout } = await new Deno.Command("git", { args, cwd, stderr: "null" }).output();
  return success ? new TextDecoder().decode(stdout).trim() : null;
};

/** Mit git statt über die Schnittstelle von GitHub: Die lässt ohne Anmeldung nur wenige Abrufe zu. */
async function cloneApp(): Promise<string> {
  const folder = await Deno.makeTempDir();
  // Kein `finally`: `fail` beendet mit Deno.exit und überspränge es. Nach einem nicht gefangenen Fehler käme `unload`
  // nicht, deshalb fängt das Ende dieser Datei alles.
  globalThis.addEventListener("unload", () => Deno.removeSync(folder, { recursive: true }));
  const done = await run(folder, "clone", "--quiet", "--filter=blob:none", "--no-checkout", REPO, ".");
  return done === null ? fail(`${REPO} ist nicht erreichbar.`) : folder;
}

/** Null, wenn es dort keinen Vertrag gibt. */
async function remote(app: string, ref: string): Promise<{ commit: string; files: Files } | null> {
  // Nach dem Mergen und Löschen des Zweigs liegt der Commit auf keinem Zweig mehr, GitHub kennt ihn aber noch.
  if (/^[0-9a-f]{40}$/.test(ref)) await run(app, "fetch", "--quiet", "--filter=blob:none", "origin", ref);
  const commit = await run(app, "rev-parse", "--verify", `${ref}^{commit}`);
  if (!commit) return null;
  const folder = `${app}/Vertrag`;
  await Deno.remove(folder, { recursive: true }).catch(() => {});
  if (await run(app, "checkout", commit, "--", "Vertrag") === null) return null;
  return { commit, files: readFolder(folder) };
}

function readFolder(root: string, folder = "", files: Files = new Map()): Files {
  for (const { name, isDirectory } of Deno.readDirSync(`${root}/${folder}`)) {
    if (isDirectory) readFolder(root, `${folder}${name}/`, files);
    else files.set(folder + name, Deno.readTextFileSync(`${root}/${folder}${name}`));
  }
  return files;
}

function contractNumber(files: Files): number {
  const number = JSON.parse(files.get("aktionen.json") ?? "{}").contract;
  return Number.isInteger(number) && number > 0 ? number : fail("aktionen.json nennt keine Nummer.");
}

function differences(ours: Files, theirs: Files): string[] {
  return [...new Set([...ours.keys(), ...theirs.keys()])].filter((name) =>
    ours.get(name) !== theirs.get(name)
  );
}

/** Nummer → Commit. */
function readState(): Map<number, string> {
  let text = "";
  try {
    text = Deno.readTextFileSync(new URL("STAND", ROOT));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return new Map(
    text.split("\n").filter(Boolean).map((line) => {
      const [number, commit] = line.split(" ");
      return [Number(number), commit!];
    }),
  );
}

/** Je Zweck eine Datei, damit eine Function nur lädt, was sie braucht. `later` haben nicht alle Fassungen. */
const MODULES: Record<string, { name: string; parts: string[]; later?: string[] }> = {
  "fassungen.ts": { name: "CONTRACTS", parts: ["aktionen", "mahlzeit"], later: ["karten"] },
  "bereiche.ts": { name: "AREAS", parts: ["bereiche"] },
  "uebungen.ts": { name: "EXERCISES", parts: ["uebungen"] },
};

function modules(numbers: number[]): Map<string, string> {
  return new Map(
    Object.entries(MODULES).map(([file, { name, parts: always, later = [] }]) => {
      const partsOf = (n: number) => {
        const present = new Set([...Deno.readDirSync(new URL(`${n}/`, ROOT))].map(({ name }) => name));
        return [...always, ...later.filter((part) => present.has(`${part}.json`))];
      };
      const imports = numbers.flatMap((n) =>
        partsOf(n).map((part) => `import ${part}${n} from "./${n}/${part}.json" with { type: "json" };`)
      );
      const entries = numbers.map((n) => {
        const all = partsOf(n).map((part) => `${part}: ${part}${n}`).join(", ");
        return `  ${n}: ${always.length > 1 ? `{ ${all} }` : `${always[0]}${n}`},`;
      });
      const lines = ["// Erzeugt von scripts/vertrag.ts, nicht von Hand ändern.", ...imports, ""];
      return [file, [...lines, `export const ${name} = {`, ...entries, "};", ""].join("\n")];
    }),
  );
}

async function fetchContract(app: string, ref: string): Promise<void> {
  if (!/^[0-9a-f]{7,40}$/.test(ref)) {
    fail("Aufruf: deno task vertrag <Commit> oder deno task vertrag --pruefen");
  }
  const found = await remote(app, ref) ?? fail("Dieser Commit hat keinen Ordner Vertrag/.");
  const number = contractNumber(found.files);
  const state = readState();
  await Deno.remove(new URL(`${number}/`, ROOT), { recursive: true }).catch(() => {});
  for (const [name, text] of found.files) {
    const target = new URL(`${number}/${name}`, ROOT);
    await Deno.mkdir(new URL(".", target), { recursive: true });
    await Deno.writeTextFile(target, text);
  }
  state.set(number, found.commit);
  const numbers = [...state.keys()].sort((a, b) => a - b);
  for (const old of numbers.splice(0, Math.max(0, numbers.length - KEEP))) {
    state.delete(old);
    await Deno.remove(new URL(`${old}/`, ROOT), { recursive: true });
  }
  await Deno.writeTextFile(new URL("STAND", ROOT), numbers.map((n) => `${n} ${state.get(n)}\n`).join(""));
  for (const [file, text] of modules(numbers)) await Deno.writeTextFile(new URL(file, ROOT), text);
  print(`Fassung ${number}: ${found.files.size} Dateien. Vorhanden: ${numbers.join(", ")}`);
}

async function check(app: string): Promise<void> {
  const state = readState();
  const numbers = [...state.keys()];
  if (numbers.length === 0) fail("vertrag/STAND ist leer.");
  for (const [file, text] of modules(numbers)) {
    if (Deno.readTextFileSync(new URL(file, ROOT)) !== text) fail(`${file} passt nicht zu STAND.`);
  }
  const main = await remote(app, "origin/main");
  for (const [number, commit] of state) {
    const ours = readFolder(new URL(`${number}`, ROOT).pathname);
    const sources = [[commit.slice(0, 7), await remote(app, commit)] as const];
    // Erst wenn main diese Nummer hat, muss die Kopie auch dazu passen.
    if (main && contractNumber(main.files) === number) sources.push(["main", main]);
    for (const [name, theirs] of sources) {
      const wrong = theirs ? differences(ours, theirs.files) : ["Ordner Vertrag/ fehlt"];
      if (wrong.length > 0) fail(`Fassung ${number} weicht von ${name} ab: ${wrong.join(", ")}`);
      print(`Fassung ${number} gleich mit ${name}`);
    }
  }
}

if (import.meta.main) {
  const [argument = ""] = Deno.args;
  if (argument !== "--pruefen" && !/^[0-9a-f]{7,40}$/.test(argument)) {
    fail("Aufruf: deno task vertrag <Commit> oder deno task vertrag --pruefen");
  }
  try {
    const app = await cloneApp();
    if (argument === "--pruefen") await check(app);
    else await fetchContract(app, argument);
  } catch (error) {
    fail(`Abgebrochen: ${Deno.inspect(error)}`);
  }
}
