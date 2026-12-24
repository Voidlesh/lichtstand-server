// Jeder Zustand der Seite im Browser, in zwei Breiten und nur mit der Tastatur.
import { assert, assertEquals, assertFalse, assertMatch } from "@std/assert";
import { API, setSwitch, sql } from "../integration/_hilfe.ts";
import { Ai, App, CLAUDE, page as direct } from "../integration/_verbinden.ts";
import { openWindow, testPage, Window } from "./_browser.ts";

/** App mit Code und eine KI, die danach begonnen hat. */
async function begun(redirect = CLAUDE) {
  const app = await App.signedIn();
  const ai = await Ai.register(redirect);
  const code = await app.code();
  return { app, ai, code, authorization: await ai.begin() };
}

testPage("Ganzer Weg nur mit der Tastatur, auch über ein Neuladen hinweg", async (window) => {
  const { app, ai, code, authorization } = await begun();
  const { page } = window;
  await window.open(authorization);
  assertEquals(await page.title(), "KI mit Lichtstand verbinden");
  assertEquals(await page.evaluate("document.activeElement.id"), "code", "Feld ist sofort bereit");
  await window.picture("01-code");
  await page.keyboard.type(code.toLowerCase().replace("-", ""));
  assertEquals(await page.getByLabel("Code", { exact: true }).inputValue(), code);
  await page.keyboard.press("Tab");
  assertEquals(await page.evaluate("document.activeElement.textContent"), "Weiter");
  await window.picture("02-code-eingegeben");
  await page.keyboard.press("Enter");

  const number = await window.number();
  assert(number >= 10 && number <= 99);
  assertEquals(await page.evaluate("document.activeElement.textContent"), "Deine Zahl");
  await window.picture("03-zahl");
  await page.reload();
  assertEquals(await window.number(), number, "nach dem Neuladen dieselbe Zahl");

  const { authorization_id } = (await app.confirm(number)).body;
  await page.getByText("Die Zahl stimmt.").waitFor();
  await window.picture("04-zahl-stimmt");
  const target = await app.consent(authorization_id);
  assertEquals((await app.approve(target)).status, 204);
  await page.getByText("Ziel erreicht").waitFor();
  assertEquals(page.url(), target);
  assertEquals((await ai.exchange(page.url())).status, 200);
  await page.goBack().catch(() => null);
  assertFalse(page.url().includes("/verbinden"), "Seite steht nicht im Verlauf");
});

testPage("Verbunden: kurz vor dem Sprung", async (window) => {
  const { app, code, authorization } = await begun();
  // 204: Der Browser bleibt auf der Seite stehen.
  await window.page.context().route(`${CLAUDE}**`, (route) => route.fulfill({ status: 204 }));
  await window.open(authorization);
  await window.submit(code);
  const { authorization_id } = (await app.confirm(await window.number())).body;
  await app.approve(await app.consent(authorization_id));
  await window.expectHeading("Verbunden");
  assertEquals(await window.page.evaluate("sessionStorage.length"), 0);
  await window.picture("05-verbunden");
});

testPage(
  "Fehler am Feld: zu kurz, falsch, abgelaufen, kein Netz. Danach geht es dort weiter",
  async (window) => {
    const { app, code, authorization } = await begun();
    const { page } = window;
    await window.open(authorization);
    const problem = async (text: string, name: string) => {
      await page.getByRole("alert").filter({ hasText: text }).waitFor();
      assertEquals(await page.evaluate("document.activeElement.id"), "code");
      assertEquals(await page.getByLabel("Code", { exact: true }).getAttribute("aria-invalid"), "true");
      await window.picture(name);
    };
    await window.submit("ABC");
    await problem("Der Code hat acht Zeichen", "06-zu-kurz");
    await window.submit("AAAA-AAAA");
    await problem("Dieser Code stimmt nicht.", "07-code-falsch");

    await page.route(`${API}/**`, (route) => route.abort("internetdisconnected"));
    await window.submit(code);
    await problem("Keine Verbindung zum Netz.", "08-kein-netz");
    await page.unroute(`${API}/**`);

    await sql`update public.pairings set expires_at = now() where user_id = ${app.session.userId}`;
    await window.submit(code);
    await problem("Dieser Code ist abgelaufen.", "09-code-abgelaufen");
    await window.submit(await app.code());
    await window.number();
  },
);

testPage("Kein Netz beim Warten: Die Zahl bleibt, danach geht es von selbst weiter", async (window) => {
  const { code, authorization } = await begun();
  await window.open(authorization);
  await window.submit(code);
  const number = await window.number();
  await window.page.route(`${API}/**`, (route) => route.abort("internetdisconnected"));
  await window.page.getByText("Kein Netz.").waitFor();
  await window.picture("10-zahl-kein-netz");
  await window.page.unroute(`${API}/**`);
  await window.page.getByText("Warte auf dein iPhone").waitFor();
  assertEquals(await window.number(), number);
});

testPage("Auf dem iPhone abgelehnt oder falsche Zahl", async (window) => {
  for (
    const [heading, name] of [["Abgelehnt", "11-abgelehnt"], [
      "Die Zahl war falsch",
      "12-zahl-falsch",
    ]] as const
  ) {
    const { app, code, authorization } = await begun();
    await window.open(authorization);
    await window.submit(code);
    const number = await window.number();
    if (name === "11-abgelehnt") await app.deny();
    else await app.confirm(number === 99 ? 98 : number + 1);
    await window.expectHeading(heading);
    await window.picture(name);
  }
});

testPage("Zweimal benutzt: beide Fenster erfahren es", async (window, browser) => {
  const { app, code, authorization } = await begun();
  const other = await openWindow(browser);
  await other.open(authorization);
  await other.submit(code);
  await other.number();
  await window.open(await (await Ai.register()).begin());
  await window.submit(code);
  await window.expectHeading("Dieser Code wurde schon benutzt");
  await other.expectHeading("Dieser Code wurde schon benutzt");
  assertEquals((await app.current()).reason, "used_twice");
  await window.picture("13-zweimal-benutzt");
});

testPage("Zu alt begonnen, Anmeldung abgelaufen, Adresse nicht erlaubt", async (window) => {
  const app = await App.signedIn();
  const ai = await Ai.register();
  const old = await ai.begin();
  await window.open(old);
  await window.submit(await app.code());
  await window.expectHeading("Diese Anmeldung ist älter als dein Code");
  await window.picture("14-zu-alt-begonnen");

  await window.open("erfunden");
  await window.submit(await app.code());
  await window.expectHeading("Anmeldung abgelaufen");
  await window.picture("15-anmeldung-abgelaufen");

  const foreign = await begun("https://boese.example/cb");
  await window.open(foreign.authorization);
  await window.submit(foreign.code);
  await window.expectHeading("Diese KI geht hier nicht");
  await window.picture("16-adresse-nicht-erlaubt");
});

testPage("Zeit abgelaufen, während die Zahl dasteht", async (window) => {
  const { app, code, authorization } = await begun();
  await window.open(authorization);
  await window.submit(code);
  await window.number();
  await sql`update public.pairings set expires_at = now() where user_id = ${app.session.userId}`;
  await window.expectHeading("Zeit abgelaufen");
  await window.picture("17-zeit-abgelaufen");
});

testPage("Pause: Meldung und noch einmal versuchen", async (window) => {
  const { code, authorization } = await begun();
  await setSwitch("mcp", "off");
  await window.open(authorization);
  await window.submit(code);
  await window.expectHeading("Lichtstand macht gerade Pause");
  await window.picture("18-pause");
  await setSwitch("mcp", "on");
  await window.page.getByRole("button", { name: "Noch einmal versuchen" }).press("Enter");
  await window.page.getByRole("button", { name: "Weiter" }).press("Enter");
  await window.number();
});

testPage(
  "Als Popup von ChatGPT geöffnet: Nach dem Rücksprung erreicht es das erste Fenster noch",
  async (window) => {
    const back = "https://chatgpt.com/connector/oauth/abc";
    const { app, code, authorization } = await begun(back);
    const { page } = window;
    const context = page.context();
    await context.route("https://chatgpt.com/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>ChatGPT</title>Ziel erreicht",
      }));
    await page.goto("https://chatgpt.com/");
    const opened = page.waitForEvent("popup");
    await page.evaluate(`window.received = null;
    addEventListener("message", ({ data }) => window.received = data);
    window.popup = open("http://127.0.0.1:3000/verbinden?authorization_id=${authorization}", "_blank", "popup")`);
    const popup = new Window(await opened);
    await popup.expectHeading("Code aus Lichtstand");
    assertEquals(await page.evaluate("popup.closed"), false);
    await popup.submit(code);
    const { authorization_id } = (await app.confirm(await popup.number())).body;
    await app.approve(await app.consent(authorization_id));
    await popup.page.getByText("Ziel erreicht").waitFor();
    assertEquals(await popup.page.evaluate("window.opener !== null"), true);
    await popup.page.evaluate("window.opener?.postMessage('verbunden', 'https://chatgpt.com')");
    await page.waitForFunction("window.received !== null", undefined, { timeout: 3_000 }).catch(() => {});
    assertEquals(await page.evaluate("window.received"), "verbunden");
  },
  {},
  "https://chatgpt.com/",
);

testPage("Antwort mit der Adresse geht verloren: Die nächste Abfrage bringt sie noch", async (window) => {
  const { app, code, authorization } = await begun();
  const { page } = window;
  await window.open(authorization);
  await window.submit(code);
  const { authorization_id } = (await app.confirm(await window.number())).body;
  let lost = 0;
  await page.route(`${API}/functions/v1/connect/poll`, async (route) => {
    const response = await route.fetch();
    if (lost > 0 || !(await response.text()).includes("redirect_url")) return route.fulfill({ response });
    lost++;
    await route.abort("connectionreset");
  });
  const target = await app.consent(authorization_id);
  await app.approve(target);
  await page.getByText("Ziel erreicht").waitFor();
  assertEquals([lost, page.url()], [1, target]);
});

testPage("Ohne Vorgang und Startseite", async (window) => {
  await window.open(null);
  await window.expectHeading("Starte in deiner KI");
  await window.picture("19-ohne-vorgang");
  const response = await window.page.goto("http://127.0.0.1:3000/");
  assertEquals(response?.status(), 200);
  await window.picture("20-startseite");
});

testPage("Ohne JavaScript", async (window) => {
  await window.open("egal");
  assertEquals(await window.heading(), "Diese Seite braucht JavaScript");
  assertFalse(await window.page.locator("form").isVisible());
  await window.picture("21-ohne-javascript");
}, { javaScriptEnabled: false });

testPage("Fremdes Ziel: Die Seite springt nicht, auch wenn der Server es nennt", async (window) => {
  const { code, authorization } = await begun();
  const { page } = window;
  for (const target of ["https://boese.example/?code=x", "javascript:alert(1)", `${CLAUDE}2?code=x`]) {
    await page.route(`${API}/functions/v1/connect/*`, (route) =>
      route.fulfill({
        json: route.request().url().endsWith("claim")
          ? { poll: "x", number: 42 }
          : { state: "approved", redirect_url: target },
        headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
      }));
    await window.open(authorization);
    await window.submit(code);
    await window.expectHeading("Hier geht es nicht weiter");
    // Auch nach dem Trennen muss klar sein, wie es weitergeht.
    assertMatch(await page.locator("#text").innerText(), /trenne sie\. Tippe in Lichtstand auf „Neuer Code“/);
    if (target.startsWith("java")) await window.picture("22-unbekanntes-ziel");
    assertMatch(page.url(), /^http:\/\/127\.0\.0\.1:3000\/verbinden/);
  }
  assertEquals((await direct.claim(authorization, code)).status, 200, "Server hat davon nichts gemerkt");
});
