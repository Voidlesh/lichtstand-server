import { isArea } from "../_shared/areas.ts";
import { reject } from "../_shared/body.ts";
import { newestContract, writableAreas } from "../_shared/catalog.ts";

export interface Rights {
  areas: string[];
  write_areas: string[];
}

/** Mindestens ein Bereich. Ändern nur, wo auch gelesen werden darf und es etwas zu ändern gibt. */
export function checkRights(areas: unknown, write: unknown): Rights {
  if (!Array.isArray(areas) || !Array.isArray(write) || areas.length === 0) reject();
  if (new Set(areas).size !== areas.length || new Set(write).size !== write.length) reject();
  const writable = writableAreas(newestContract());
  if (!areas.every(isArea) || !write.every((area) => areas.includes(area) && writable.has(area))) reject();
  return { areas, write_areas: write };
}
