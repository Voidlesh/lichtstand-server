declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

/** Läuft auch dann zu Ende, wenn die App aufgelegt hat oder die Antwort schon raus ist. */
export function inBackground(work: Promise<unknown>): void {
  EdgeRuntime.waitUntil(work);
}
