import registry from "../../data/japan-travel-release-ids.json";

export type JapanTravelRelease = keyof typeof registry;
export const CHUGOKU_DEPENDENCIES: JapanTravelRelease = "travel-chugoku-01-dependencies";

export function isJapanTravelRelease(id: string): id is JapanTravelRelease {
  return Object.hasOwn(registry, id);
}

export function japanTravelWordIds(release: JapanTravelRelease): readonly string[] {
  return registry[release];
}

export const JAPAN_TRAVEL_WORD_IDS: ReadonlySet<string> = new Set(Object.values(registry).flat());

// These words were published through the verified Chubu 01 dependency release.
// The regional publishers reuse them and only insert the remaining words.
const publishedDependencies: Partial<Record<JapanTravelRelease, readonly string[]>> = {
  "travel-kanto-01": ["beach", "hydrangea", "tea-house"],
  "travel-kanto-02": ["bell-tower", "steam-locomotive", "storehouse", "stone-buddha"],
  "travel-hokkaido-01": ["morning-market", "salmon-roe", "fishing-boat", "forest", "squid"],
  "travel-hokkaido-02": ["snow"],
  "travel-kyushu-01": ["stone-pavement", "turret", "paper-crane"],
  "travel-okinawa-01": ["sea-turtle", "cliff", "rock", "sunset"],
  "travel-okinawa-02": ["lighthouse"],
  "travel-chubu-02": ["hiking-trail"],
};

/** The Chugoku dependency publication reuses the original Chugoku locks. */
export function japanMediaRetentionRelease(release: JapanTravelRelease): JapanTravelRelease {
  return release === CHUGOKU_DEPENDENCIES ? "travel-chugoku-01" : release;
}

export function previouslyPublishedJapanWordIds(release: JapanTravelRelease): readonly string[] {
  return publishedDependencies[release] ?? [];
}

export function newJapanTravelWordIds(release: JapanTravelRelease): readonly string[] {
  const prior = new Set(previouslyPublishedJapanWordIds(release));
  return japanTravelWordIds(release).filter(id => !prior.has(id));
}
