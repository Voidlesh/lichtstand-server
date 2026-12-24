// Ablauf: Code einlösen, Zahl zeigen, warten, bis auf dem iPhone erlaubt wurde, zurück zur KI.
import { isAllowedTarget } from "./adressen.js";

/** Setzt scripts/seite.ts ein. */
const SERVER = "https://server.invalid/functions/v1/connect";
const POLL_MS = 2_000;
const STORED = "verbinden";

const NEW_CODE =
  "Tippe in Lichtstand auf „Neuer Code“ und starte danach die Verbindung in deiner KI noch einmal.";

/** Die Zustimmung kann schon da sein, auch wenn diese Seite davon nichts mehr erfahren hat. */
const CHECK_CONNECTION =
  "Sieh in Lichtstand unter Deine eigene KI nach. Steht dort schon eine neue Verbindung, trenne sie.";

/** Unter dem Feld, weil man es dort gleich noch einmal versuchen kann. */
const PROBLEMS = {
  code_wrong: "Dieser Code stimmt nicht. Vergleiche ihn mit dem in Lichtstand.",
  code_expired:
    "Dieser Code ist abgelaufen. Tippe in Lichtstand auf „Neuer Code“ und gib den neuen hier ein.",
  offline: "Keine Verbindung zum Netz. Prüfe sie und versuche es noch einmal.",
  other: "Das hat gerade nicht geklappt. Bitte versuche es gleich noch einmal.",
};

/** Hier geht es auf dieser Seite nicht weiter. */
const MESSAGES = {
  missing: [
    "Starte in deiner KI",
    "Hol dir zuerst den Code in Lichtstand unter Einstellungen, Deine eigene KI, Verbinden. Starte danach die Verbindung in deiner KI, dann öffnet sich diese Seite von selbst.",
  ],
  request_expired: [
    "Anmeldung abgelaufen",
    "Starte die Verbindung in deiner KI noch einmal. Hilft das nicht, entferne Lichtstand in deiner KI und füge es neu hinzu.",
  ],
  expired: ["Zeit abgelaufen", `${CHECK_CONNECTION} ${NEW_CODE}`],
  started_before: [
    "Diese Anmeldung ist älter als dein Code",
    `Die Reihenfolge zählt: erst der Code, dann die Verbindung in der KI. ${NEW_CODE}`,
  ],
  used_twice: [
    "Dieser Code wurde schon benutzt",
    "Ein Code gilt nur einmal. Warst du das nicht selbst, sieh in Lichtstand unter Deine eigene KI nach, ob dort eine Verbindung steht, die du nicht kennst. " +
    NEW_CODE,
  ],
  address_not_allowed: [
    "Diese KI geht hier nicht",
    "Verbinden kannst du Claude, ChatGPT und Programme auf deinem eigenen Computer. Es wurde nichts freigegeben. Starte die Verbindung dort und tippe vorher in Lichtstand auf „Neuer Code“.",
  ],
  unknown_target: [
    "Hier geht es nicht weiter",
    `Das Ziel ist unbekannt, deshalb springt die Seite nicht dorthin. ${CHECK_CONNECTION} ${NEW_CODE}`,
  ],
  denied: ["Abgelehnt", "Es wurde nichts freigegeben. Du kannst das Fenster schließen."],
  wrong_number: ["Die Zahl war falsch", `Es wurde nichts freigegeben. ${NEW_CODE}`],
  mcp_off: [
    "Lichtstand macht gerade Pause",
    "Verbinden geht im Moment nicht. Bitte versuche es später noch einmal.",
  ],
  approved: ["Verbunden", "Du kommst jetzt zurück zu deiner KI."],
};

const $ = (selector) => document.querySelector(selector);
const authorization = new URLSearchParams(location.search).get("authorization_id");
const input = $("#code");
const submit = $("form button");
let timer;

function show(view, step) {
  for (const part of document.querySelectorAll("[data-view]")) part.hidden = part.dataset.view !== view;
  const steps = [...document.querySelectorAll("[data-step]")];
  const at = step === "all" ? steps.length : steps.findIndex((item) => item.dataset.step === step);
  steps.forEach((item, index) => {
    item.classList.toggle("past", index < at);
    if (index === at) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
  // Wer nichts sieht oder nur die Tastatur nutzt, landet am Anfang des neuen Inhalts.
  $(`[data-view="${view}"] h2`).focus();
}

function showMessage(name) {
  clearTimeout(timer);
  sessionStorage.removeItem(STORED);
  const [title, text] = MESSAGES[name];
  $("#title").textContent = title;
  $("#text").textContent = text;
  $("#again").hidden = name !== "mcp_off";
  show("message", name === "approved" ? "all" : null);
}

function showProblem(text) {
  $("#problem").textContent = text;
  input.setAttribute("aria-invalid", String(text !== ""));
  if (text) input.focus();
}

/** Antwort oder Fehlercode. Wirft nie. */
async function ask(path, body) {
  try {
    const response = await fetch(`${SERVER}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const answer = await response.json();
    return response.ok ? { answer } : { code: answer.code ?? "other" };
  } catch (error) {
    // Ein TypeError heißt: Es kam gar keine lesbare Antwort.
    return { code: error instanceof TypeError ? "offline" : "other" };
  }
}

/** Großbuchstaben, nur Zeichen eines Codes, Strich in der Mitte. */
function formatted(text) {
  const plain = text.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return plain.length > 4 ? `${plain.slice(0, 4)}-${plain.slice(4)}` : plain;
}

input.addEventListener("input", () => {
  // Mitten im Text nicht umbauen, sonst springt die Schreibmarke.
  if (input.selectionStart === input.value.length) input.value = formatted(input.value);
  showProblem("");
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.getAttribute("aria-disabled") === "true") return;
  const code = formatted(input.value);
  if (code.length < 9) return showProblem("Der Code hat acht Zeichen, zum Beispiel ABCD-2345.");
  submit.setAttribute("aria-disabled", "true");
  submit.textContent = "Wird geprüft …";
  const { answer, code: failure } = await ask("claim", { authorization_id: authorization, code });
  submit.removeAttribute("aria-disabled");
  submit.textContent = "Weiter";
  if (answer) {
    // Beim Neuladen geht es hier weiter. Nur in diesem Fenster und nur, bis es fertig ist.
    sessionStorage.setItem(STORED, JSON.stringify({ authorization, ...answer }));
    waitForPhone(answer);
  } else if (Object.hasOwn(MESSAGES, failure)) showMessage(failure);
  else showProblem(PROBLEMS[failure] ?? PROBLEMS.other);
});

$("#again").addEventListener("click", () => {
  show("code", "code");
  input.focus();
});

function waitForPhone({ poll, number }) {
  const waiting = $("#waiting");
  const setWaiting = (text) => {
    // Nur bei einer Änderung, sonst liest ein Vorleseprogramm alle zwei Sekunden dasselbe vor.
    if (waiting.textContent !== text) waiting.textContent = text;
  };
  $("#number").textContent = number;
  $("#lead").textContent = "Tippe diese Zahl jetzt in Lichtstand ein. Nenne sie niemandem.";
  show("number", "number");
  setWaiting("Warte auf dein iPhone …");

  let asking = false;
  let confirmed = false;
  const next = async () => {
    if (asking) return;
    asking = true;
    clearTimeout(timer);
    const { answer, code } = await ask("poll", { poll });
    asking = false;
    if (code) {
      setWaiting(
        code === "offline" ? "Kein Netz. Es geht weiter, sobald es wieder da ist." : "Einen Moment …",
      );
    } else if (answer.state === "approved") return leave(answer.redirect_url);
    else if (answer.state === "denied") {
      return showMessage(answer.reason in MESSAGES ? answer.reason : "denied");
    } else if (answer.state === "expired") return showMessage("expired");
    else if (answer.state === "confirmed") {
      if (!confirmed) show("number", "done");
      confirmed = true;
      $("#lead").textContent = "Die Zahl stimmt. Erlaube den Zugriff jetzt in Lichtstand.";
      setWaiting("Warte auf dein iPhone …");
    } else setWaiting("Warte auf dein iPhone …");
    timer = setTimeout(next, POLL_MS);
  };
  // Im Hintergrund bremsen Browser die Uhr, und die Adresse gilt nur eine Minute.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !$('[data-view="number"]').hidden) next();
  });
  next();
}

function leave(target) {
  if (!isAllowedTarget(target)) return showMessage("unknown_target");
  showMessage("approved");
  // Ohne Eintrag im Verlauf: Zurück führt nicht wieder hierher.
  location.replace(target);
}

function start() {
  if (!authorization) return showMessage("missing");
  const stored = JSON.parse(sessionStorage.getItem(STORED) ?? "null");
  if (stored?.authorization === authorization) return waitForPhone(stored);
  sessionStorage.removeItem(STORED);
  show("code", "code");
  input.focus();
}

start();
