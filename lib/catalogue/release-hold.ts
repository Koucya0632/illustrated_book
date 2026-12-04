// The unpublished travel programme and its expansion topic remain held.
export function isHeldCatalogueScope(id: string): boolean {
  return id === "outdoor-activities" ||
    /^travel-(?:hokkaido|tohoku|kanto|chubu|kansai|chugoku|shikoku|kyushu|okinawa)(?:-|$)/.test(id);
}
