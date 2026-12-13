import ids from "@/data/australian-mainline-excluded-ids.json";
import type { LearningDirection } from "./settings";

export const australianMainlineExcludedIds: readonly string[] = ids;
const excluded = new Set<string>(ids);

/** Exclusion is from discovery and automatic new cards, not the dictionary. */
export function excludedFromAustralianMainline(id: string, direction: LearningDirection): boolean {
  return direction === "zh-en" && excluded.has(id);
}
