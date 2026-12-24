// Wohin diese Seite springen darf. Zweite Prüfung nach dem Server, gleiche Liste wie _shared/redirects.ts
// (ein Test vergleicht beide).
const ALLOWED = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,100}$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^http:\/\/(localhost|127\.0\.0\.1):[1-9][0-9]{0,4}\/callback$/,
];

/** @param {unknown} target */
export function isAllowedTarget(target) {
  if (typeof target !== "string") return false;
  const end = target.indexOf("?");
  return end > 0 && ALLOWED.some((pattern) => pattern.test(target.slice(0, end)));
}
