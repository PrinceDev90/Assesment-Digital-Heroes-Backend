import { readFileSync } from "node:fs";
import { supabaseAdmin } from "../db/supabase.js";

const divisionsSeed = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/divisions-catalog.json", import.meta.url), "utf8")
);
const gallerySeed = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/work-gallery.json", import.meta.url), "utf8")
);

/**
 * Return all six print divisions (reads from Supabase if seeded, otherwise canonical catalog).
 */
export async function getAllDivisions() {
  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin.from("divisions").select("*");
    if (!error && Array.isArray(data) && data.length > 0) {
      return data;
    }
  }
  return divisionsSeed;
}

/**
 * Return a single division by ID, or null if not found.
 */
export async function getDivisionById(divisionId) {
  const divisions = await getAllDivisions();
  return divisions.find((d) => d.id === divisionId) || null;
}

/**
 * Return live work gallery specimens, optionally filtered by divisionId.
 */
export async function getGalleryItems(divisionId = "all") {
  if (!divisionId || divisionId === "all") return gallerySeed;
  return gallerySeed.filter((item) => item.divisionId === divisionId);
}
