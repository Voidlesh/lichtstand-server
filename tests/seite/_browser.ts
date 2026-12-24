// Die gebaute Seite mit ihren echten Kopfzeilen, bedient in Chromium gegen den lokalen Stapel.
import { assert, assertEquals } from "@std/assert";
import { type Browser, type BrowserContextOptions, chromium, type Page } from "playwright";
import { API, test } from "../integration/_hilfe.ts";
import { PAGE } from "../integration/_verbinden.ts";

const ROOT = await Deno.makeTempDir();
const built = await new Deno.Command(Deno.execPath(), {
  args: ["run", "-RW", new URL("../../scripts/seite.ts", import.meta.url).pathname, API, ROOT],
}).output();
assert(built.success, new TextDecoder().decode(built.stderr));

interface Rule {
  source: string;
  headers: { key: string; value: string }[];
}
const RULES: Rule[] = JSON.parse(await Deno.readTextFile(`${ROOT}/vercel.json`)).headers;
const headersFor = (path: string) =>
  RULES.filter(({ source }) => new RegExp(`^${source}$`).test(path || "/"))
    .flatMap(({ headers }) => headers.map(({ key, value }): [string, string] => [key, value]));
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
};

/** Wie Vercel mit `cleanUrls`. */
async function serve(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/$/, "");
  const file = /\.\w+$/.test(path) ? path : `${path}/index.html`;
  const body = await Deno.readFile(ROOT + file).catch(() => null);
  if (!body) return new Response(null, { status: 404 });
  return new Response(body, {
    headers: [...headersFor(path), ["content-type", TYPES[file.split(".").at(-1)!]!]],
  });
}

/** Ordner für die Bilder. Ohne ihn wird nur geprüft. */
const PICTURES = Deno.env.get("BILDER");
const SIZES = { schmal: { width: 390, height: 844 }, breit: { width: 1280, height: 800 } };

/** Läuft im Browser. */
const TOO_WIDE = `[document.documentElement, ...document.querySelectorAll("main *")]
  .filter((part) => part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== "inline")
  .map((part) => part.tagName + "." + part.className)`;

export class Window {
  readonly outside: string[] = [];
  readonly complaints: string[] = [];
  constructor(readonly page: Page) {}

  async open(authorization: string | null): Promise<void> {
    await this.page.goto(`${PAGE}/verbinden${authorization ? `?authorization_id=${authorization}` : ""}`);
  }
  async submit(code: string): Promise<void> {
    await this.page.getByLabel("Code", { exact: true }).fill(code);
    await this.page.getByRole("button", { name: "Weiter" }).click();
  }
  heading = (): Promise<string> => this.page.locator("h2:visible").innerText();
  async expectHeading(text: string): Promise<void> {
    const headings = this.page.locator("h2:visible");
    await headings.filter({ hasText: text }).waitFor({ timeout: 10_000 }).catch(() => {});
    assertEquals(await headings.allInnerTexts(), [text]);
  }
  async number(): Promise<number> {
    await this.expectHeading("Deine Zahl");
    return Number(await this.page.locator("#number").innerText());
  }

  /** Beide Breiten: nichts ragt hinaus, nichts ist abgeschnitten. */
  async picture(name: string): Promise<void> {
    for (const [size, viewport] of Object.entries(SIZES)) {
      await this.page.setViewportSize(viewport);
      const wide = await this.page.evaluate(TOO_WIDE);
      assertEquals(wide, [], `${name} ${size}`);
      if (PICTURES) {
        await this.page.screenshot({
          path: `${PICTURES}/${name}-${size}.png`,
          fullPage: true,
          animations: "disabled",
        });
      }
    }
    await this.page.setViewportSize(SIZES.schmal);
  }
}

/** Jeder Test bekommt ein frisches Fenster. Nichts darf nach außen gehen oder an der Sicherheitsregel scheitern. */
export function testPage(
  name: string,
  fn: (window: Window, browser: Browser) => Promise<void>,
  options: BrowserContextOptions = {},
  target = "https://claude.ai/api/mcp/auth_callback?",
): void {
  test(name, async () => {
    const server = Deno.serve({ port: 3000, hostname: "127.0.0.1", onListen() {} }, serve);
    const browser = await chromium.launch();
    try {
      const window = await openWindow(browser, options);
      await fn(window, browser);
      assertEquals(window.complaints, []);
      assertEquals(
        window.outside.filter((url) => !url.startsWith(target)),
        [],
      );
    } finally {
      await browser.close();
      await server.shutdown();
    }
  });
}

export async function openWindow(browser: Browser, options: BrowserContextOptions = {}): Promise<Window> {
  const context = await browser.newContext({ viewport: SIZES.schmal, locale: "de-DE", ...options });
  const window = new Window(await context.newPage());
  await context.route((url) => url.origin !== PAGE && url.origin !== API, async (route) => {
    window.outside.push(route.request().url());
    await route.fulfill({ body: "Ziel erreicht" });
  });
  window.page.on("console", (message) => {
    if (/Content Security Policy|Uncaught/.test(message.text())) window.complaints.push(message.text());
  });
  window.page.on("pageerror", (error) => window.complaints.push(error.name));
  return window;
}
