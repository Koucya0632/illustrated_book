// The unpublished travel programme and its expansion topic remain held.
export function isHeldCatalogueScope(id: string): boolean {
  return id === "outdoor-activities" ||
    /^travel-(?:hokkaido|tohoku|kanto|chubu|kansai|chugoku|shikoku|kyushu|okinawa)(?:-|$)/.test(id);
}

// Chubu 01 uses live categories, including categories maintained by older
// releases. Guard its word IDs independently to keep routine updates away.
export const CHUBU01_HELD_WORD_IDS: ReadonlySet<string> = new Set([
  "beluga",
  "earthen-wall",
  "engawa",
  "irori-hearth",
  "karaage",
  "karakuri-puppet",
  "kishimen",
  "lattice-window",
  "maglev-train",
  "maneki-neko",
  "mitarashi-dango",
  "orca",
  "pigeon",
  "rice-field",
  "sacred-tree",
  "sake-brewery",
  "samurai-armor",
  "samurai-residence",
  "shrimp",
  "snow-rope-support",
  "wagyu",
  "water-cannon",
  "waterway",
]);
