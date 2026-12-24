import { serviceOf } from "../_shared/redirects.ts";

/** Was die App über eine KI zeigt. `label` stammt aus der Adresse, `client_name` hat sich die KI selbst gegeben. */
export function describe(client_name: string | null, address: string) {
  return { label: serviceOf(address), client_name: readable(client_name ?? ""), address };
}

/** Ohne Steuer- und unsichtbare Zeichen, die eine andere Schreibrichtung oder leere Namen vortäuschen. */
function readable(name: string): string {
  return name.replace(/[\p{C}\s]+/gu, " ").trim();
}
