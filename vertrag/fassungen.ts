// Erzeugt von scripts/vertrag.ts, nicht von Hand ändern.
import aktionen1 from "./1/aktionen.json" with { type: "json" };
import bereiche1 from "./1/bereiche.json" with { type: "json" };
import mahlzeit1 from "./1/mahlzeit.json" with { type: "json" };
import uebungen1 from "./1/uebungen.json" with { type: "json" };

export const CONTRACTS = {
  1: { aktionen: aktionen1, bereiche: bereiche1, mahlzeit: mahlzeit1, uebungen: uebungen1 },
};
