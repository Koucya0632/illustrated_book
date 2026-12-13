import images from "@/data/australian-category-images.json";
import type { Category } from "@/types";
import type { LearningDirection } from "./settings";

export type AustralianCategoryImages = Record<string, string>;
export const australianCategoryImages: AustralianCategoryImages = images;

export function validateAustralianCategoryImages(source: AustralianCategoryImages): void {
  for (const [id, url] of Object.entries(source)) {
    let valid = false;
    try { valid = new URL(url).protocol === "https:"; } catch { /* invalid */ }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || !valid) {
      throw new Error(`invalid Australian category image: ${id}`);
    }
  }
}

validateAustralianCategoryImages(australianCategoryImages);

/** Keep the shared Japanese cover intact when projecting Australian topics. */
export function applyAustralianCategoryImage(
  category: Category, direction: LearningDirection | undefined,
  source: AustralianCategoryImages = australianCategoryImages,
): Category {
  const imageUrl = direction === "zh-en" ? source[category.id] : undefined;
  return imageUrl ? { ...category, imageUrl } : category;
}
