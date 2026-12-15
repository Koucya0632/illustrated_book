/** Exact reviewed image URLs whose important features are cropped by a wide spot card.
 * Any other URL falls back to cover until reviewed independently. Other cities
 * and card consumers keep their existing fit behavior.
 */
const CONTAIN_IMAGES = new Set([
  "https://img.nexflow.team/word-images/japan/travel-okinawa-01/snorkel/0021a5eb2e2f9ef065c3787c4ab44672ad91a1b060787c80e5ca4e96f81574ca.webp",
  "https://img.nexflow.team/word-images/japan/travel-okinawa-01/life-jacket/3f0152484b0806fea07ab38f35ba7dabab02cc30e891f42980ae3b2365eebfad.webp",
  "https://img.nexflow.team/word-images/travel-tokyo/bronze-statue-476fab44aca18240da11.webp",
]);

export function ishigakiImageFit(cityId: string, imageUrl: string | undefined): "cover" | "contain" {
  return cityId === "ishigaki" && !!imageUrl && CONTAIN_IMAGES.has(imageUrl) ? "contain" : "cover";
}
