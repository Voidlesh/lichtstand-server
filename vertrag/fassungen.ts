// Erzeugt von scripts/vertrag.ts, nicht von Hand ändern.
import aktionen1 from "./1/aktionen.json" with { type: "json" };
import mahlzeit1 from "./1/mahlzeit.json" with { type: "json" };
import aktionen2 from "./2/aktionen.json" with { type: "json" };
import mahlzeit2 from "./2/mahlzeit.json" with { type: "json" };
import aktionen3 from "./3/aktionen.json" with { type: "json" };
import mahlzeit3 from "./3/mahlzeit.json" with { type: "json" };
import aktionen4 from "./4/aktionen.json" with { type: "json" };
import mahlzeit4 from "./4/mahlzeit.json" with { type: "json" };

export const CONTRACTS = {
  1: { aktionen: aktionen1, mahlzeit: mahlzeit1 },
  2: { aktionen: aktionen2, mahlzeit: mahlzeit2 },
  3: { aktionen: aktionen3, mahlzeit: mahlzeit3 },
  4: { aktionen: aktionen4, mahlzeit: mahlzeit4 },
};
