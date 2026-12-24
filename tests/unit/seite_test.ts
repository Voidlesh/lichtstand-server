// Die Seite zum Verbinden: gleiche Adressen wie der Server, nur ihr Ursprung, keine Fremddienste.
import { assert, assertEquals, assertFalse } from "@std/assert";
import { isAllowedTarget } from "../../seite/verbinden/adressen.js";
import { serviceOf } from "../../supabase/functions/_shared/redirects.ts";
import { withPage } from "../../supabase/functions/connect/page.ts";

const read = (name: string) => Deno.readTextFileSync(new URL(`../../seite/${name}`, import.meta.url));

Deno.test("Seite und Server erlauben dieselben Adressen", () => {
  const patterns = (text: string) =>
    [...text.matchAll(/\^https?:.*?\$/g)].map(([found]) => found.replaceAll("\\", ""));
  assertEquals(patterns(read("verbinden/adressen.js")).length, 4);
  const addresses = [
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/abc_-9",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "http://localhost:1234/callback",
    "http://127.0.0.1:65535/callback",
    "http://127.0.0.1:65536/callback",
    "http://localhost:99999/callback",
    "http://localhost:6274/oauth/callback",
    "http://localhost:6274/auth/callback",
    "https://claude.ai/api/mcp/auth_callback2",
    "https://claude.ai.example/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/a/b",
    "http://localhost/callback",
    "http://localhost:0/callback",
    "https://localhost:1234/callback",
    "javascript:alert(1)",
    "",
  ];
  for (const address of addresses) {
    assertEquals(isAllowedTarget(`${address}?code=x`), serviceOf(address) !== null, address);
  }
  for (const target of [null, undefined, 1, "https://claude.ai/api/mcp/auth_callback"]) {
    assertFalse(isAllowedTarget(target));
  }
});

Deno.test("Nur unsere Seite bekommt die Freigabe für den Browser", async () => {
  Deno.env.set("PAGE_ORIGIN", "https://seite.invalid");
  const ask = (method: string, origin: string) =>
    withPage(new Request("http://x/connect/claim", { method, headers: { origin } }), () => {
      throw new Error("nicht so weit");
    });
  const preflight = await ask("OPTIONS", "https://seite.invalid");
  assertEquals(preflight.status, 204);
  for (
    const answer of [preflight, await ask("OPTIONS", "https://boese.example"), await ask("POST", "null")]
  ) {
    assertEquals(answer.headers.get("access-control-allow-origin"), "https://seite.invalid");
    assertFalse(answer.headers.has("access-control-allow-credentials"));
  }
  assertEquals((await ask("OPTIONS", "https://boese.example")).status, 400);
  assertEquals((await ask("GET", "https://seite.invalid")).status, 405);
});

Deno.test("Seite: strenge Kopfzeilen, nichts von außen, kein Skript im HTML", () => {
  const [{ headers }] = JSON.parse(read("vercel.json")).headers;
  const value = (name: string) => headers.find(({ key }: { key: string }) => key === name)?.value;
  const policy = value("Content-Security-Policy");
  for (const part of ["default-src 'none'", "script-src 'self'", "frame-ancestors 'none'"]) {
    assert(policy.includes(part), part);
  }
  assertFalse(/unsafe|\*/.test(policy));
  assertEquals(value("Cross-Origin-Opener-Policy"), undefined, "steht je Seite einmal, nicht doppelt");
  assertEquals([value("Referrer-Policy"), value("Cache-Control")], ["no-referrer", "no-store"]);
  for (const name of ["index.html", "verbinden/index.html"]) {
    const html = read(name);
    assertFalse(/<script(?![^>]* src="\/)|<style| style=| on[a-z]+=|(src|href)="(?!\/)/.test(html), name);
  }
  assertFalse(/cookie|localStorage/i.test(read("verbinden/verbinden.js")));
});

Deno.test("Kontrast: jeder Text mindestens 4,5 zu 1, Rand des Feldes mindestens 3 zu 1", () => {
  const css = read("stil.css");
  const color = (name: string) => css.match(new RegExp(`--${name}: (#[0-9a-f]{6})`))![1]!;
  const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map((value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: number[], b: number[]) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light! + 0.05) / (dark! + 0.05);
  };
  // Hellste Stelle der Karte (5 % Weiß darüber) und des Hintergrunds (Anfang des Verlaufs).
  const card = channels(color("card")).map((value) => value + (255 - value) * 0.05);
  const top = channels(css.match(/transparent\) no-repeat/) ? "#34363f" : "");
  const track = channels(color("track"));
  const pairs: [string, number[], number[], number][] = [
    ["Text auf Karte", channels(color("text")), card, 4.5],
    ["leiser Text auf Karte", channels(color("text-soft")), card, 4.5],
    ["leiser Text auf Hintergrund", channels(color("text-soft")), top, 4.5],
    ["Fehler auf Karte", channels(color("problem")), card, 4.5],
    ["Knopf", channels(color("on-accent")), channels(color("accent")), 4.5],
    ["Knopf wartet", channels(color("on-accent")), channels("#4b8f7f"), 4.5],
    ["Platzhalter", channels(css.match(/placeholder \{\s*color: (#[0-9a-f]{6})/)![1]!), track, 4.5],
    ["Schrittnummer", channels(color("text-soft")), track, 4.5],
    ["Rand des Feldes", channels(color("field-line")), card, 3],
  ];
  for (const [what, a, b, least] of pairs) {
    assert(contrast(a, b) >= least, `${what}: ${contrast(a, b).toFixed(2)}`);
  }
});
