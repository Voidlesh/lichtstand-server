export function inWords(seconds: number): string {
  if (seconds <= 60) return "einer Minute";
  return seconds <= 3600 ? "einer Stunde" : `${Math.ceil(seconds / 3600)} Stunden`;
}
