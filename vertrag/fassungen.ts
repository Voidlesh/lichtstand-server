// Erzeugt von scripts/vertrag.ts, nicht von Hand ändern.
import aktionen1 from "./1/aktionen.json" with { type: "json" };
import mahlzeit1 from "./1/mahlzeit.json" with { type: "json" };
import aktionen8 from "./8/aktionen.json" with { type: "json" };
import mahlzeit8 from "./8/mahlzeit.json" with { type: "json" };
import karten8 from "./8/karten.json" with { type: "json" };

export const CONTRACTS = {
  1: { aktionen: aktionen1, mahlzeit: mahlzeit1 },
  8: { aktionen: aktionen8, mahlzeit: mahlzeit8, karten: karten8 },
};
