// deno run -RW scripts/seite.ts <Adresse des Projekts> <Zielordner>
// Baut die Seite zum Verbinden mit der Adresse des Servers. Im Repo steht mit Absicht nur ein Platzhalter.
import { fail, print } from "./_werkzeug.ts";

const PLACEHOLDER = "https://server.invalid";
const SOURCE = new URL("../seite/", import.meta.url);

/** Dateien, in denen die Adresse vorkommen muss: Aufrufe und Content-Security-Policy. */
const WITH_ADDRESS = ["vercel.json", "verbinden/verbinden.js"];

function copy(folder: string, address: string, target: string): void {
  Deno.mkdirSync(`${target}/${folder}`, { recursive: true });
  for (const { name, isDirectory } of Deno.readDirSync(new URL(folder, SOURCE))) {
    if (isDirectory) {
      copy(`${folder}${name}/`, address, target);
      continue;
    }
    const text = Deno.readTextFileSync(new URL(folder + name, SOURCE));
    if (WITH_ADDRESS.includes(folder + name) !== text.includes(PLACEHOLDER)) {
      fail(`Platzhalter in ${folder}${name} fehlt oder steht dort zu viel.`);
    }
    Deno.writeTextFileSync(`${target}/${folder}${name}`, text.replaceAll(PLACEHOLDER, address));
  }
}

const [address = "", target] = Deno.args;
if (!/^https?:\/\/[a-z0-9.:-]+$/.test(address) || !target) {
  fail("Aufruf: scripts/seite.ts https://<Projekt>.supabase.co <Zielordner>");
}
copy("", address, target);
print(`Seite für ${address} liegt in ${target}`);
