// Erzeugt von scripts/vertrag.ts, nicht von Hand ändern.
import aktionen1 from "./1/aktionen.json" with { type: "json" };
import mahlzeit1 from "./1/mahlzeit.json" with { type: "json" };
import aktionen2 from "./2/aktionen.json" with { type: "json" };
import mahlzeit2 from "./2/mahlzeit.json" with { type: "json" };
import aktionen3 from "./3/aktionen.json" with { type: "json" };
import mahlzeit3 from "./3/mahlzeit.json" with { type: "json" };
import aktionen4 from "./4/aktionen.json" with { type: "json" };
import mahlzeit4 from "./4/mahlzeit.json" with { type: "json" };
import aktionen5 from "./5/aktionen.json" with { type: "json" };
import mahlzeit5 from "./5/mahlzeit.json" with { type: "json" };
import karten5 from "./5/karten.json" with { type: "json" };
import aktionen6 from "./6/aktionen.json" with { type: "json" };
import mahlzeit6 from "./6/mahlzeit.json" with { type: "json" };
import aktionen7 from "./7/aktionen.json" with { type: "json" };
import mahlzeit7 from "./7/mahlzeit.json" with { type: "json" };

export const CONTRACTS = {
  1: { aktionen: aktionen1, mahlzeit: mahlzeit1 },
  2: { aktionen: aktionen2, mahlzeit: mahlzeit2 },
  3: { aktionen: aktionen3, mahlzeit: mahlzeit3 },
  4: { aktionen: aktionen4, mahlzeit: mahlzeit4 },
  5: { aktionen: aktionen5, mahlzeit: mahlzeit5, karten: karten5 },
  6: { aktionen: aktionen6, mahlzeit: mahlzeit6 },
  7: { aktionen: aktionen7, mahlzeit: mahlzeit7 },
};
