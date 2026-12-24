// Wohin eine KI nach der Anmeldung zurückspringen darf. Immer die ganze Adresse: Auf demselben Server kann auch
// etwas Fremdes liegen. Welcher Dienst es ist, sagt nur sie, der Name der KI ist frei erfunden.

/** 1 bis 65535. */
const PORT = "([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])";

const SERVICES: [address: RegExp, label: string][] = [
  [/^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/, "Claude"],
  [/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,100}$/, "ChatGPT"],
  [/^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/, "ChatGPT"],
  [
    new RegExp(`^http://(localhost|127\\.0\\.0\\.1):${PORT}(/oauth)?/callback$`),
    "Programm auf einem Computer",
  ],
];

/** Null: nicht erlaubt. */
export function serviceOf(address: string): string | null {
  return SERVICES.find(([pattern]) => pattern.test(address))?.[1] ?? null;
}

/** Gehört das Ziel, das Supabase nach der Zustimmung nennt, zur geprüften Adresse, und bringt es einen Code mit? */
export function belongsTo(target: string, address: string): boolean {
  const [base, query, ...rest] = target.split("?");
  if (base !== address || query === undefined || rest.length > 0 || /[\s#\\]/.test(target)) return false;
  return Boolean(new URLSearchParams(query).get("code"));
}
